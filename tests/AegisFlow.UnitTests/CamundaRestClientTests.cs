using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using AegisFlow.Camunda;

namespace AegisFlow.UnitTests;

/// <summary>The REST client sends what the Orchestration Cluster API expects and turns its problem answers into exceptions.</summary>
[TestClass]
public sealed class CamundaRestClientTests
{
    private sealed class Recorder(Func<HttpRequestMessage, HttpResponseMessage> answer) : HttpMessageHandler
    {
        public List<(HttpMethod Method, string Path, JsonNode? Body)> Requests { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var text = request.Content is null ? null : await request.Content.ReadAsStringAsync(ct);
            Requests.Add((request.Method, request.RequestUri!.AbsolutePath, text is { Length: > 0 } && text.TrimStart().StartsWith('{') ? JsonNode.Parse(text) : null));
            return answer(request);
        }
    }

    private static HttpResponseMessage Json(string json, HttpStatusCode status = HttpStatusCode.OK) => new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private static (CamundaRestClient, Recorder) Client(Func<HttpRequestMessage, HttpResponseMessage> answer)
    {
        var rec = new Recorder(answer);
        return (new CamundaRestClient(new HttpClient(rec) { BaseAddress = new Uri("http://camunda:8080/") }), rec);
    }

    [TestMethod]
    public async Task Activation_uses_long_polling_and_milliseconds()
    {
        var (client, rec) = Client(_ => Json("""{"jobs":[{"jobKey":"2251799813685250","type":"notify","processInstanceKey":"1","retries":3,"customHeaders":{"template":"granted"},"variables":{"requestId":"R-1","validDays":30}}]}"""));
        var jobs = await client.ActivateJobsAsync(new JobActivation("notify", "w1", TimeSpan.FromSeconds(60), 8, TimeSpan.FromSeconds(20)));
        var (method, path, body) = rec.Requests.Single();
        Assert.AreEqual("/v2/jobs/activation", path);
        Assert.AreEqual(HttpMethod.Post, method);
        Assert.AreEqual(60000, (long)body!["timeout"]!);
        Assert.AreEqual(20000, (long)body["requestTimeout"]!);
        Assert.AreEqual(8, (int)body["maxJobsToActivate"]!);
        Assert.AreEqual("2251799813685250", jobs[0].JobKey);
        Assert.AreEqual("granted", jobs[0].Header("template"));
        Assert.AreEqual("R-1", jobs[0].Variable("requestId"));
        Assert.AreEqual("30", jobs[0].Variable("validDays"));
    }

    [TestMethod]
    public async Task Failing_a_job_sends_retries_and_back_off()
    {
        var (client, rec) = Client(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        await client.FailJobAsync("99", 2, "LDAP down", TimeSpan.FromSeconds(10));
        var (_, path, body) = rec.Requests.Single();
        Assert.AreEqual("/v2/jobs/99/failure", path);
        Assert.AreEqual(2, (int)body!["retries"]!);
        Assert.AreEqual(10000, (long)body["retryBackOff"]!);
    }

    [TestMethod]
    public async Task Search_filters_leave_out_what_is_not_set()
    {
        var (client, rec) = Client(_ => Json("""{"items":[],"page":{"totalItems":0}}"""));
        await client.SearchUserTasksAsync(new UserTaskFilter(Assignee: "E10010"));
        var filter = rec.Requests.Single().Body!["filter"]!.AsObject();
        Assert.AreEqual("E10010", (string)filter["assignee"]!);
        Assert.AreEqual("CREATED", (string)filter["state"]!);
        Assert.IsFalse(filter.ContainsKey("candidateGroup"));
    }

    [TestMethod]
    public async Task Variable_values_are_parsed_from_their_json_text()
    {
        var (client, _) = Client(_ => Json("""{"items":[{"name":"requestId","value":"\"R-1\""},{"name":"validDays","value":"30"},{"name":"routing","value":"{\"managerApproval\":true}"}],"page":{"totalItems":3}}"""));
        var vars = await client.GetVariablesAsync("1");
        Assert.AreEqual("R-1", vars["requestId"].GetString());
        Assert.AreEqual(30, vars["validDays"].GetInt32());
        Assert.IsTrue(vars["routing"].GetProperty("managerApproval").GetBoolean());
    }

    [TestMethod]
    public async Task Problem_answers_become_CamundaException()
    {
        var (client, _) = Client(_ => Json("""{"type":"about:blank","title":"INVALID_STATE","status":409,"detail":"Command 'COMPLETE' rejected: job is not activated"}""", HttpStatusCode.Conflict));
        var e = await Assert.ThrowsExceptionAsync<CamundaException>(() => client.CompleteJobAsync("5", null));
        Assert.AreEqual(409, e.Status);
        Assert.AreEqual("INVALID_STATE", e.Title);
        StringAssert.Contains(e.Detail, "not activated");
    }

    [TestMethod]
    public async Task A_missing_user_task_is_null()
    {
        var (client, _) = Client(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
        Assert.IsNull(await client.GetUserTaskAsync("123"));
    }
}
