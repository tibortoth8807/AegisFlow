using System.Collections.Concurrent;
using System.Text.Json;
using AegisFlow.Camunda;

namespace AegisFlow.IntegrationTests;

/// <summary>
/// ICamundaClient without a cluster, for the API contract tests: records what the API asked for and answers with
/// the user tasks and variables a test puts in. (The Camunda tests use the real engine in a container.)
/// </summary>
public sealed class FakeCamunda : ICamundaClient
{
    public ConcurrentQueue<(string Process, string Json)> Started { get; } = new();
    public ConcurrentQueue<(string Name, string Key)> Messages { get; } = new();
    public ConcurrentQueue<(string Key, string Json)> CompletedTasks { get; } = new();
    public ConcurrentDictionary<string, (UserTaskItem Task, Dictionary<string, JsonElement> Vars)> Tasks { get; } = new();
    public Exception? FailWith { get; set; }
    private long _key = 2251799813685248;

    public string AddTask(string elementId, string? assignee, IReadOnlyList<string>? groups, object variables)
    {
        var key = Interlocked.Increment(ref _key).ToString();
        var vars = JsonSerializer.SerializeToElement(variables, CamundaJson.Options).EnumerateObject().ToDictionary(p => p.Name, p => p.Value.Clone());
        Tasks[key] = (new UserTaskItem(key, elementId, elementId, "1", "access-request", "CREATED", assignee, groups ?? [], DateTimeOffset.UtcNow, null, "approval-decision"), vars);
        return key;
    }

    private Task Check() => FailWith is { } e ? Task.FromException(e) : Task.CompletedTask;

    public async Task<ProcessInstanceCreated> CreateProcessInstanceAsync(string processDefinitionId, object variables, IReadOnlyList<string>? tags = null, CancellationToken ct = default)
    {
        await Check();
        Started.Enqueue((processDefinitionId, JsonSerializer.Serialize(variables, variables.GetType(), CamundaJson.Options)));
        return new ProcessInstanceCreated(Interlocked.Increment(ref _key).ToString(), processDefinitionId, "1", 1);
    }

    public async Task<string?> PublishMessageAsync(string name, string correlationKey, object? variables = null, TimeSpan? timeToLive = null, CancellationToken ct = default)
    {
        await Check();
        Messages.Enqueue((name, correlationKey));
        return "1";
    }

    public async Task<SearchResult<UserTaskItem>> SearchUserTasksAsync(UserTaskFilter filter, int limit = 100, CancellationToken ct = default)
    {
        await Check();
        var items = Tasks.Values.Select(t => t.Task)
            .Where(t => filter.Assignee is null || t.Assignee == filter.Assignee)
            .Where(t => filter.CandidateGroup is null || (t.CandidateGroups ?? []).Contains(filter.CandidateGroup))
            .ToList();
        return new(items, new SearchPage(items.Count));
    }

    public Task<UserTaskItem?> GetUserTaskAsync(string userTaskKey, CancellationToken ct = default) => Task.FromResult(Tasks.TryGetValue(userTaskKey, out var t) ? t.Task : null);
    public Task<IReadOnlyDictionary<string, JsonElement>> GetUserTaskVariablesAsync(string userTaskKey, CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyDictionary<string, JsonElement>>(Tasks[userTaskKey].Vars);
    public Task<string?> GetUserTaskFormAsync(string userTaskKey, CancellationToken ct = default) => Task.FromResult<string?>("""{"id":"approval-decision","components":[]}""");
    public Task AssignUserTaskAsync(string userTaskKey, string assignee, CancellationToken ct = default)
    {
        var t = Tasks[userTaskKey];
        Tasks[userTaskKey] = (t.Task with { Assignee = assignee }, t.Vars);
        return Task.CompletedTask;
    }
    public async Task CompleteUserTaskAsync(string userTaskKey, object variables, CancellationToken ct = default)
    {
        await Check();
        Tasks.TryRemove(userTaskKey, out _);
        CompletedTasks.Enqueue((userTaskKey, JsonSerializer.Serialize(variables, CamundaJson.Options)));
    }

    public Task<SearchResult<ElementInstanceItem>> SearchElementInstancesAsync(string processInstanceKey, bool activeOnly, CancellationToken ct = default) =>
        Task.FromResult(new SearchResult<ElementInstanceItem>([new ElementInstanceItem("9", "Task_managerApproval", "Manager approval", "USER_TASK", "ACTIVE", false, null, null)], new SearchPage(1)));
    public Task<SearchResult<IncidentItem>> SearchIncidentsAsync(IncidentFilter filter, int limit = 100, CancellationToken ct = default) =>
        Task.FromResult(new SearchResult<IncidentItem>([], new SearchPage(0)));
    public Task<IReadOnlyDictionary<string, JsonElement>> GetVariablesAsync(string processInstanceKey, CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyDictionary<string, JsonElement>>(new Dictionary<string, JsonElement>());
    public Task<SearchResult<ProcessInstanceItem>> SearchProcessInstancesAsync(ProcessInstanceFilter filter, int limit = 100, CancellationToken ct = default) =>
        Task.FromResult(new SearchResult<ProcessInstanceItem>([], new SearchPage(0)));

    public Task<Topology> GetTopologyAsync(CancellationToken ct = default) => Task.FromResult(new Topology("fake", 1, 1, []));
    public Task<DeploymentResult> DeployAsync(IReadOnlyList<(string FileName, byte[] Content)> resources, CancellationToken ct = default) => Task.FromResult(new DeploymentResult("1", []));
    public Task CancelProcessInstanceAsync(string processInstanceKey, CancellationToken ct = default) => Task.CompletedTask;
    public Task<IReadOnlyList<ActivatedJob>> ActivateJobsAsync(JobActivation request, CancellationToken ct = default) => Task.FromResult<IReadOnlyList<ActivatedJob>>([]);
    public Task CompleteJobAsync(string jobKey, object? variables, CancellationToken ct = default) => Task.CompletedTask;
    public Task FailJobAsync(string jobKey, int retries, string errorMessage, TimeSpan retryBackOff, CancellationToken ct = default) => Task.CompletedTask;
    public Task ThrowErrorAsync(string jobKey, string errorCode, string errorMessage, object? variables, CancellationToken ct = default) => Task.CompletedTask;
    public Task UpdateJobRetriesAsync(string jobKey, int retries, CancellationToken ct = default) => Task.CompletedTask;
    public Task ResolveIncidentAsync(string incidentKey, CancellationToken ct = default) => Task.CompletedTask;
}
