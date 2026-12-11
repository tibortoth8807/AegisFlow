using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace AegisFlow.Camunda;

/// <summary>The operations of the Orchestration Cluster REST API (v2) that Aegis Flow uses.</summary>
public interface ICamundaClient
{
    Task<Topology> GetTopologyAsync(CancellationToken ct = default);
    Task<DeploymentResult> DeployAsync(IReadOnlyList<(string FileName, byte[] Content)> resources, CancellationToken ct = default);

    Task<ProcessInstanceCreated> CreateProcessInstanceAsync(string processDefinitionId, object variables, IReadOnlyList<string>? tags = null, CancellationToken ct = default);
    Task CancelProcessInstanceAsync(string processInstanceKey, CancellationToken ct = default);
    Task<SearchResult<ProcessInstanceItem>> SearchProcessInstancesAsync(ProcessInstanceFilter filter, int limit = 100, CancellationToken ct = default);
    Task<SearchResult<ElementInstanceItem>> SearchElementInstancesAsync(string processInstanceKey, bool activeOnly, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, JsonElement>> GetVariablesAsync(string processInstanceKey, CancellationToken ct = default);

    Task<IReadOnlyList<ActivatedJob>> ActivateJobsAsync(JobActivation request, CancellationToken ct = default);
    Task CompleteJobAsync(string jobKey, object? variables, CancellationToken ct = default);
    Task FailJobAsync(string jobKey, int retries, string errorMessage, TimeSpan retryBackOff, CancellationToken ct = default);
    Task ThrowErrorAsync(string jobKey, string errorCode, string errorMessage, object? variables, CancellationToken ct = default);
    Task UpdateJobRetriesAsync(string jobKey, int retries, CancellationToken ct = default);

    Task<SearchResult<UserTaskItem>> SearchUserTasksAsync(UserTaskFilter filter, int limit = 100, CancellationToken ct = default);
    Task<UserTaskItem?> GetUserTaskAsync(string userTaskKey, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, JsonElement>> GetUserTaskVariablesAsync(string userTaskKey, CancellationToken ct = default);
    Task<string?> GetUserTaskFormAsync(string userTaskKey, CancellationToken ct = default);
    Task AssignUserTaskAsync(string userTaskKey, string assignee, CancellationToken ct = default);
    Task CompleteUserTaskAsync(string userTaskKey, object variables, CancellationToken ct = default);

    Task<string?> PublishMessageAsync(string name, string correlationKey, object? variables = null, TimeSpan? timeToLive = null, CancellationToken ct = default);

    Task<SearchResult<IncidentItem>> SearchIncidentsAsync(IncidentFilter filter, int limit = 100, CancellationToken ct = default);
    Task ResolveIncidentAsync(string incidentKey, CancellationToken ct = default);
}

public sealed record Topology(string? GatewayVersion, int ClusterSize, int PartitionsCount, IReadOnlyList<JsonElement>? Brokers);
public sealed record DeploymentResult(string DeploymentKey, IReadOnlyList<JsonElement> Deployments);
public sealed record ProcessInstanceCreated(string ProcessInstanceKey, string ProcessDefinitionId, string ProcessDefinitionKey, int ProcessDefinitionVersion);

public sealed record SearchResult<T>(IReadOnlyList<T> Items, SearchPage Page);
public sealed record SearchPage(long TotalItems);

public sealed record ProcessInstanceFilter(string? ProcessDefinitionId = null, string? State = null, string? ProcessInstanceKey = null, string? ParentProcessInstanceKey = null);
public sealed record ProcessInstanceItem(string ProcessInstanceKey, string ProcessDefinitionId, string State, DateTimeOffset? StartDate, DateTimeOffset? EndDate,
    bool HasIncident, string? ParentProcessInstanceKey);

public sealed record ElementInstanceItem(string ElementInstanceKey, string ElementId, string? ElementName, string Type, string State, bool HasIncident,
    DateTimeOffset? StartDate, DateTimeOffset? EndDate);

public sealed record JobActivation(string Type, string Worker, TimeSpan Timeout, int MaxJobsToActivate, TimeSpan RequestTimeout, IReadOnlyList<string>? FetchVariable = null);

public sealed record ActivatedJob
{
    public required string JobKey { get; init; }
    public required string Type { get; init; }
    public required string ProcessInstanceKey { get; init; }
    public string ProcessDefinitionId { get; init; } = "";
    public string ElementId { get; init; } = "";
    public string ElementInstanceKey { get; init; } = "";
    public int Retries { get; init; }
    public Dictionary<string, string> CustomHeaders { get; init; } = new();
    public JsonObject Variables { get; init; } = new();

    /// <summary>The job variables as a typed object (camelCase JSON, unknown variables ignored).</summary>
    public T VariablesAs<T>() => Variables.Deserialize<T>(CamundaJson.Options) ?? throw new InvalidOperationException($"Job {JobKey} has no variables for {typeof(T).Name}.");

    public string? Variable(string name) => Variables[name] is JsonValue v && v.TryGetValue<string>(out var s) ? s : Variables[name]?.ToJsonString();
    public string Header(string name) => CustomHeaders.TryGetValue(name, out var v) ? v : throw new InvalidOperationException($"Job {JobKey} ({Type}) has no header '{name}'.");
}

public sealed record UserTaskFilter(string? Assignee = null, string? CandidateGroup = null, string? State = "CREATED", string? ProcessInstanceKey = null, string? ElementId = null);
public sealed record UserTaskItem(string UserTaskKey, string? Name, string ElementId, string ProcessInstanceKey, string ProcessDefinitionId, string State,
    string? Assignee, IReadOnlyList<string>? CandidateGroups, DateTimeOffset? CreationDate, DateTimeOffset? DueDate, string? FormKey);

public sealed record IncidentFilter(string? State = "ACTIVE", string? ProcessInstanceKey = null, string? ProcessDefinitionId = null);
public sealed record IncidentItem(string IncidentKey, string ErrorType, string? ErrorMessage, string ElementId, string ProcessInstanceKey, string ProcessDefinitionId,
    string? JobKey, string State, DateTimeOffset? CreationTime);

/// <summary>An error answer of the cluster (RFC 9457 problem details), kept for the API to map.</summary>
public sealed class CamundaException(int status, string title, string? detail) : Exception($"Camunda answered {status} {title}: {detail}")
{
    public int Status { get; } = status;
    public string Title { get; } = title;
    public string? Detail { get; } = detail;
}

public static class CamundaJson
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };
}
