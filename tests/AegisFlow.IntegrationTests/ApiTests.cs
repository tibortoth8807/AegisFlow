using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using AegisFlow.Camunda;
using AegisFlow.Core;
using Microsoft.EntityFrameworkCore;

namespace AegisFlow.IntegrationTests;

/// <summary>The API over HTTP – authentication, validation, permissions, error contract – with a fake Camunda.</summary>
[TestClass]
public sealed class ApiTests
{
    private ApiFactory _app = null!;

    [TestInitialize] public void Init() => _app = new ApiFactory();
    [TestCleanup] public void Cleanup() => _app.Dispose();

    private static async Task<JsonObject> Problem(HttpResponseMessage r, HttpStatusCode status, string code)
    {
        Assert.AreEqual(status, r.StatusCode, await r.Content.ReadAsStringAsync());
        Assert.AreEqual("application/problem+json", r.Content.Headers.ContentType?.MediaType);
        var body = (await r.Content.ReadFromJsonAsync<JsonObject>())!;
        Assert.AreEqual(code, (string?)body["code"]);
        Assert.IsNotNull(body["traceId"]);
        return body;
    }

    [TestMethod]
    public async Task Without_a_user_the_api_answers_401()
    {
        var r = await _app.CreateClient().GetAsync("/api/requests");
        Assert.AreEqual(HttpStatusCode.Unauthorized, r.StatusCode);
    }

    [TestMethod]
    public async Task Submitting_a_request_starts_the_process_with_the_variables_the_model_reads()
    {
        var r = await _app.As(People.Manager).PostAsJsonAsync("/api/requests", new { beneficiaryId = People.Employee, appCode = "CRM", role = "Administrator", justification = "Cleanup of duplicate CRM accounts" });
        Assert.AreEqual(HttpStatusCode.Created, r.StatusCode, await r.Content.ReadAsStringAsync());
        var (process, json) = _app.Fake.Started.Single();
        Assert.AreEqual(Bpmn.Processes.AccessRequest, process);
        var v = JsonNode.Parse(json)!;
        Assert.AreEqual(People.Employee, (string?)v["beneficiaryId"]);
        Assert.AreEqual(true, (bool?)v["requestedByManager"]);
        Assert.AreEqual(true, (bool?)v["privileged"]);
        Assert.AreEqual("high", (string?)v["risk"]);
        Assert.AreEqual("ldap-group", (string?)v["provisioning"]);
        Assert.AreEqual(People.CrmOwner, (string?)v["ownerId"]);
        var created = (await r.Content.ReadFromJsonAsync<JsonObject>())!;
        var id = (string)created["id"]!;
        Assert.IsNotNull(await _app.Db(db => db.Requests.FirstOrDefaultAsync(x => x.Id == id && x.ProcessInstanceKey != null)));
    }

    [TestMethod]
    public async Task Asking_for_someone_who_is_not_your_report_is_403()
    {
        var r = await _app.As(People.Employee).PostAsJsonAsync("/api/requests", new { beneficiaryId = People.CrmOwner, appCode = "CRM", role = "Reader", justification = "I want my boss to have this" });
        await Problem(r, HttpStatusCode.Forbidden, "forbidden");
        Assert.IsTrue(_app.Fake.Started.IsEmpty);
    }

    [TestMethod]
    public async Task A_short_justification_is_400_with_the_field()
    {
        var r = await _app.As(People.Employee).PostAsJsonAsync("/api/requests", new { appCode = "CRM", role = "Reader", justification = "short" });
        var body = await Problem(r, HttpStatusCode.BadRequest, "validation");
        Assert.IsNotNull(body["errors"]!["justification"]);
    }

    [TestMethod]
    public async Task An_unknown_role_is_400()
    {
        var r = await _app.As(People.Employee).PostAsJsonAsync("/api/requests", new { appCode = "CRM", role = "Wizard", justification = "Because I am a wizard, obviously" });
        await Problem(r, HttpStatusCode.BadRequest, "validation");
    }

    [TestMethod]
    public async Task Only_the_requester_can_withdraw_and_withdrawing_publishes_the_message()
    {
        var created = await (await _app.As(People.Employee).PostAsJsonAsync("/api/requests", new { appCode = "VPN", role = "Standard", justification = "Working from home on Fridays" })).Content.ReadFromJsonAsync<JsonObject>();
        var id = (string)created!["id"]!;
        await Problem(await _app.As(People.Manager).PostAsync($"/api/requests/{id}/withdraw", null), HttpStatusCode.Forbidden, "forbidden");
        Assert.AreEqual(HttpStatusCode.Accepted, (await _app.As(People.Employee).PostAsync($"/api/requests/{id}/withdraw", null)).StatusCode);
        Assert.AreEqual((Bpmn.Messages.Withdrawn, id), _app.Fake.Messages.Single());
    }

    [TestMethod]
    public async Task The_request_detail_says_where_the_process_waits()
    {
        var created = await (await _app.As(People.Employee).PostAsJsonAsync("/api/requests", new { appCode = "VPN", role = "Standard", justification = "Working from home on Fridays" })).Content.ReadFromJsonAsync<JsonObject>();
        var detail = (await _app.As(People.Employee).GetFromJsonAsync<JsonObject>($"/api/requests/{created!["id"]}"))!;
        Assert.AreEqual("Manager approval", (string?)detail["status"]!["label"]);
        await Problem(await _app.As(People.Hr).GetAsync($"/api/requests/{created["id"]}"), HttpStatusCode.Forbidden, "forbidden");
    }

    [TestMethod]
    public async Task Four_eyes_the_requester_cannot_approve_even_if_the_task_is_theirs()
    {
        var key = _app.Fake.AddTask(Bpmn.UserTasks.OwnerApproval, People.CrmOwner, null, new { requesterId = People.CrmOwner, beneficiaryId = People.CrmOwner, role = "Reader", appName = "Customer CRM" });
        var r = await _app.As(People.CrmOwner).PostAsJsonAsync($"/api/tasks/{key}/complete", new { values = new { decision = "approve" } });
        var body = await Problem(r, HttpStatusCode.Forbidden, "forbidden");
        StringAssert.Contains((string?)body["detail"], "you asked for");
        Assert.IsTrue(_app.Fake.CompletedTasks.IsEmpty);
    }

    [TestMethod]
    public async Task Four_eyes_nobody_decides_two_steps()
    {
        var key = _app.Fake.AddTask(Bpmn.UserTasks.SecurityApproval, null, [Groups.SecurityOfficers],
            new { requesterId = People.Employee, beneficiaryId = People.Employee, managerDecidedBy = People.Security, role = "Administrator", appName = "Customer CRM" });
        await Problem(await _app.As(People.Security).PostAsJsonAsync($"/api/tasks/{key}/complete", new { values = new { decision = "approve" } }), HttpStatusCode.Forbidden, "forbidden");
    }

    [TestMethod]
    public async Task A_group_task_is_claimed_then_completed_with_who_decided()
    {
        var key = _app.Fake.AddTask(Bpmn.UserTasks.SecurityApproval, null, [Groups.SecurityOfficers],
            new { requesterId = People.Employee, beneficiaryId = People.Employee, role = "Administrator", appName = "Customer CRM", beneficiaryName = "Ferenc Oláh" });
        var tasks = await _app.As(People.Security).GetFromJsonAsync<JsonArray>("/api/tasks");
        Assert.AreEqual("Ferenc Oláh – Administrator in Customer CRM", (string?)tasks!.Single()!["summary"]);
        Assert.AreEqual(HttpStatusCode.NoContent, (await _app.As(People.Security).PostAsJsonAsync($"/api/tasks/{key}/complete", new { values = new { decision = "approve" } })).StatusCode);
        var (_, json) = _app.Fake.CompletedTasks.Single();
        Assert.AreEqual(People.Security, (string?)JsonNode.Parse(json)!["decidedBy"]);
    }

    [TestMethod]
    public async Task Rejecting_needs_a_comment()
    {
        var key = _app.Fake.AddTask(Bpmn.UserTasks.ManagerApproval, People.Manager, null, new { requesterId = People.Employee, beneficiaryId = People.Employee });
        var body = await Problem(await _app.As(People.Manager).PostAsJsonAsync($"/api/tasks/{key}/complete", new { values = new { decision = "reject" } }), HttpStatusCode.BadRequest, "validation");
        Assert.IsNotNull(body["errors"]!["comment"]);
    }

    [TestMethod]
    public async Task Someone_elses_task_is_403()
    {
        var key = _app.Fake.AddTask(Bpmn.UserTasks.ManagerApproval, People.Manager, null, new { requesterId = People.Employee, beneficiaryId = People.Employee });
        await Problem(await _app.As(People.Hr).GetAsync($"/api/tasks/{key}"), HttpStatusCode.Forbidden, "forbidden");
    }

    [TestMethod]
    public async Task Camunda_conflicts_and_outages_keep_the_error_contract()
    {
        _app.Fake.FailWith = new CamundaException(409, "INVALID_STATE", "Command rejected");
        await Problem(await _app.As(People.Employee).PostAsJsonAsync("/api/requests", new { appCode = "VPN", role = "Standard", justification = "Working from home on Fridays" }),
            HttpStatusCode.Conflict, "camunda.conflict");
        _app.Fake.FailWith = new HttpRequestException("connection refused");
        await Problem(await _app.As(People.Employee).PostAsJsonAsync("/api/requests", new { appCode = "VPN", role = "Standard", justification = "Working from home on Fridays" }),
            HttpStatusCode.ServiceUnavailable, "camunda.unavailable");
    }

    [TestMethod]
    public async Task Hr_registers_a_joiner_with_the_default_access_of_the_team()
    {
        var r = await _app.As(People.Hr).PostAsJsonAsync("/api/joiners", new { name = "Lili Varga", team = "Sales Analytics", type = "internal", startDate = DateOnly.FromDateTime(DateTime.UtcNow.AddDays(10)) });
        Assert.AreEqual(HttpStatusCode.Accepted, r.StatusCode, await r.Content.ReadAsStringAsync());
        var (process, json) = _app.Fake.Started.Single();
        Assert.AreEqual(Bpmn.Processes.JoinerOnboarding, process);
        var v = JsonNode.Parse(json)!;
        Assert.AreEqual(People.Manager, (string?)v["managerId"]);
        Assert.AreEqual(2, v["defaultAccess"]!.AsArray().Count);
        Assert.AreEqual("lili.varga@aegis.example", await _app.Db(db => db.Employees.Where(e => e.Name == "Lili Varga").Select(e => e.Email).SingleAsync()));
        await Problem(await _app.As(People.Employee).PostAsJsonAsync("/api/joiners", new { name = "A B", team = "Sales Analytics", type = "internal", startDate = "2030-01-01" }), HttpStatusCode.Forbidden, "forbidden");
    }

    [TestMethod]
    public async Task Incidents_are_for_administrators()
    {
        await Problem(await _app.As(People.Employee).GetAsync("/api/incidents"), HttpStatusCode.Forbidden, "forbidden");
        Assert.AreEqual(HttpStatusCode.OK, (await _app.As(People.Admin).GetAsync("/api/incidents")).StatusCode);
    }

    [TestMethod]
    public async Task Metrics_and_health_are_open_for_Prometheus_and_Kubernetes()
    {
        var client = _app.CreateClient();
        Assert.AreEqual(HttpStatusCode.OK, (await client.GetAsync("/health/ready")).StatusCode);
        var metrics = await client.GetStringAsync("/metrics");
        StringAssert.Contains(metrics, "http_requests_received_total");
    }
}
