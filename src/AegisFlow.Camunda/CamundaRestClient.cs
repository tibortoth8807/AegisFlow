using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AegisFlow.Camunda;

/// <summary>
/// ICamundaClient over HttpClient. Keys are strings (as in API v2), JSON is camelCase, every error answer becomes a
/// <see cref="CamundaException"/> carrying the problem details of the cluster.
/// </summary>
public sealed class CamundaRestClient(HttpClient http) : ICamundaClient
{
    public async Task<Topology> GetTopologyAsync(CancellationToken ct = default) =>
        await ReadAsync<Topology>(await http.GetAsync("v2/topology", ct), ct);

    public async Task<DeploymentResult> DeployAsync(IReadOnlyList<(string FileName, byte[] Content)> resources, CancellationToken ct = default)
    {
        using var form = new MultipartFormDataContent();
        foreach (var (name, content) in resources)
        {
            var part = new ByteArrayContent(content);
            part.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            form.Add(part, "resources", name);
        }
        return await ReadAsync<DeploymentResult>(await http.PostAsync("v2/deployments", form, ct), ct);
    }

    public Task<ProcessInstanceCreated> CreateProcessInstanceAsync(string processDefinitionId, object variables, IReadOnlyList<string>? tags = null, CancellationToken ct = default) =>
        PostAsync<ProcessInstanceCreated>("v2/process-instances", new { processDefinitionId, variables, tags }, ct);

    public Task CancelProcessInstanceAsync(string processInstanceKey, CancellationToken ct = default) =>
        PostAsync($"v2/process-instances/{processInstanceKey}/cancellation", new { }, ct);

    public Task<SearchResult<ProcessInstanceItem>> SearchProcessInstancesAsync(ProcessInstanceFilter filter, int limit = 100, CancellationToken ct = default) =>
        PostAsync<SearchResult<ProcessInstanceItem>>("v2/process-instances/search", new { filter, page = new { limit } }, ct);

    public Task<SearchResult<ElementInstanceItem>> SearchElementInstancesAsync(string processInstanceKey, bool activeOnly, CancellationToken ct = default) =>
        PostAsync<SearchResult<ElementInstanceItem>>("v2/element-instances/search",
            new { filter = new { processInstanceKey, state = activeOnly ? "ACTIVE" : null }, page = new { limit = 200 } }, ct);

    public async Task<IReadOnlyDictionary<string, JsonElement>> GetVariablesAsync(string processInstanceKey, CancellationToken ct = default)
    {
        var result = await PostAsync<SearchResult<VariableItem>>("v2/variables/search", new { filter = new { processInstanceKey }, page = new { limit = 500 } }, ct);
        return ToDictionary(result.Items);
    }

    public async Task<IReadOnlyList<ActivatedJob>> ActivateJobsAsync(JobActivation r, CancellationToken ct = default)
    {
        var body = new
        {
            type = r.Type,
            worker = r.Worker,
            timeout = (long)r.Timeout.TotalMilliseconds,
            maxJobsToActivate = r.MaxJobsToActivate,
            requestTimeout = (long)r.RequestTimeout.TotalMilliseconds, // long polling: the gateway holds the request until jobs arrive
            fetchVariable = r.FetchVariable,
        };
        var result = await PostAsync<ActivationResult>("v2/jobs/activation", body, ct);
        return result.Jobs;
    }

    public Task CompleteJobAsync(string jobKey, object? variables, CancellationToken ct = default) =>
        PostAsync($"v2/jobs/{jobKey}/completion", new { variables = variables ?? new { } }, ct);

    public Task FailJobAsync(string jobKey, int retries, string errorMessage, TimeSpan retryBackOff, CancellationToken ct = default) =>
        PostAsync($"v2/jobs/{jobKey}/failure", new { retries, errorMessage = Trim(errorMessage), retryBackOff = (long)retryBackOff.TotalMilliseconds }, ct);

    public Task ThrowErrorAsync(string jobKey, string errorCode, string errorMessage, object? variables, CancellationToken ct = default) =>
        PostAsync($"v2/jobs/{jobKey}/error", new { errorCode, errorMessage = Trim(errorMessage), variables }, ct);

    public async Task UpdateJobRetriesAsync(string jobKey, int retries, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Patch, $"v2/jobs/{jobKey}") { Content = JsonContent.Create(new { changeset = new { retries } }, options: CamundaJson.Options) };
        await EnsureAsync(await http.SendAsync(request, ct), ct);
    }

    public Task<SearchResult<UserTaskItem>> SearchUserTasksAsync(UserTaskFilter filter, int limit = 100, CancellationToken ct = default) =>
        PostAsync<SearchResult<UserTaskItem>>("v2/user-tasks/search", new { filter, page = new { limit }, sort = new[] { new { field = "creationDate", order = "ASC" } } }, ct);

    public async Task<UserTaskItem?> GetUserTaskAsync(string userTaskKey, CancellationToken ct = default)
    {
        var response = await http.GetAsync($"v2/user-tasks/{userTaskKey}", ct);
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        return await ReadAsync<UserTaskItem>(response, ct);
    }

    public async Task<IReadOnlyDictionary<string, JsonElement>> GetUserTaskVariablesAsync(string userTaskKey, CancellationToken ct = default)
    {
        var result = await PostAsync<SearchResult<VariableItem>>($"v2/user-tasks/{userTaskKey}/variables/search", new { page = new { limit = 500 } }, ct);
        return ToDictionary(result.Items);
    }

    public async Task<string?> GetUserTaskFormAsync(string userTaskKey, CancellationToken ct = default)
    {
        var response = await http.GetAsync($"v2/user-tasks/{userTaskKey}/form", ct);
        if (response.StatusCode is HttpStatusCode.NoContent or HttpStatusCode.NotFound) return null;
        return (await ReadAsync<FormResult>(response, ct)).Schema;
    }

    public Task AssignUserTaskAsync(string userTaskKey, string assignee, CancellationToken ct = default) =>
        PostAsync($"v2/user-tasks/{userTaskKey}/assignment", new { assignee, allowOverride = true }, ct);

    public Task CompleteUserTaskAsync(string userTaskKey, object variables, CancellationToken ct = default) =>
        PostAsync($"v2/user-tasks/{userTaskKey}/completion", new { variables }, ct);

    public async Task<string?> PublishMessageAsync(string name, string correlationKey, object? variables = null, TimeSpan? timeToLive = null, CancellationToken ct = default)
    {
        var result = await PostAsync<JsonObject>("v2/messages/publication",
            new { name, correlationKey, timeToLive = (long)(timeToLive ?? TimeSpan.Zero).TotalMilliseconds, variables }, ct);
        return result["messageKey"]?.ToString();
    }

    public Task<SearchResult<IncidentItem>> SearchIncidentsAsync(IncidentFilter filter, int limit = 100, CancellationToken ct = default) =>
        PostAsync<SearchResult<IncidentItem>>("v2/incidents/search", new { filter, page = new { limit } }, ct);

    public Task ResolveIncidentAsync(string incidentKey, CancellationToken ct = default) =>
        PostAsync($"v2/incidents/{incidentKey}/resolution", new { }, ct);

    // ---------------------------------------------------------------- plumbing
    private sealed record ActivationResult(IReadOnlyList<ActivatedJob> Jobs);
    private sealed record VariableItem(string Name, string? Value);
    private sealed record FormResult(string? FormKey, string? Schema);

    /// <summary>Variable values come as JSON text (e.g. "\"R-1001\""); parse them once here.</summary>
    private static Dictionary<string, JsonElement> ToDictionary(IEnumerable<VariableItem> items) =>
        items.ToDictionary(v => v.Name, v => JsonDocument.Parse(v.Value ?? "null").RootElement.Clone());

    private static string Trim(string s) => s.Length <= 1000 ? s : s[..1000];

    private async Task PostAsync(string path, object body, CancellationToken ct) =>
        await EnsureAsync(await http.PostAsJsonAsync(path, body, CamundaJson.Options, ct), ct);

    private async Task<T> PostAsync<T>(string path, object body, CancellationToken ct) =>
        await ReadAsync<T>(await http.PostAsJsonAsync(path, body, CamundaJson.Options, ct), ct);

    private static async Task<T> ReadAsync<T>(HttpResponseMessage response, CancellationToken ct)
    {
        await EnsureAsync(response, ct);
        return await response.Content.ReadFromJsonAsync<T>(CamundaJson.Options, ct)
            ?? throw new CamundaException((int)response.StatusCode, "Empty response", response.RequestMessage?.RequestUri?.ToString());
    }

    private static async Task EnsureAsync(HttpResponseMessage response, CancellationToken ct)
    {
        if (response.IsSuccessStatusCode) return;
        string? title = response.ReasonPhrase, detail = null;
        try
        {
            var problem = await response.Content.ReadFromJsonAsync<JsonObject>(cancellationToken: ct);
            title = problem?["title"]?.ToString() ?? title;
            detail = problem?["detail"]?.ToString();
        }
        catch (JsonException) { /* not problem details */ }
        throw new CamundaException((int)response.StatusCode, title ?? "Error", detail);
    }
}
