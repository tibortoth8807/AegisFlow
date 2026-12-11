using System.Text.Json;
using AegisFlow.Api.Hosting;
using AegisFlow.Camunda;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using Prometheus;

namespace AegisFlow.Api.Services;

/// <summary>
/// The tasklist of Aegis Flow: the user's Camunda user tasks, with the form, and completion with the checks the
/// engine cannot make – four-eyes and the required comment on a rejection.
/// </summary>
public sealed class TaskService(ICamundaClient camunda, AegisFlowDbContext db, ICurrentUser me)
{
    private static readonly Counter Decisions = Metrics.CreateCounter("aegisflow_user_tasks_completed_total", "User tasks completed through the API.",
        new CounterConfiguration { LabelNames = ["element", "decision"] });

    public async Task<IReadOnlyList<TaskDto>> MineAsync(CancellationToken ct)
    {
        var tasks = new Dictionary<string, UserTaskItem>();
        foreach (var t in (await camunda.SearchUserTasksAsync(new UserTaskFilter(Assignee: me.Id), 200, ct)).Items) tasks[t.UserTaskKey] = t;
        var employee = await db.Employees.FindAsync([me.Id], ct);
        foreach (var group in employee?.Groups ?? [])
            foreach (var t in (await camunda.SearchUserTasksAsync(new UserTaskFilter(CandidateGroup: group), 200, ct)).Items)
                if (t.Assignee is null || t.Assignee == me.Id) tasks[t.UserTaskKey] = t;
        var list = new List<TaskDto>();
        foreach (var t in tasks.Values.OrderBy(t => t.CreationDate))
        {
            var vars = await camunda.GetUserTaskVariablesAsync(t.UserTaskKey, ct);
            list.Add(ToDto(t, vars));
        }
        return list;
    }

    public async Task<TaskDetailDto> GetAsync(string key, CancellationToken ct)
    {
        var task = await Find(key, ct);
        var vars = await camunda.GetUserTaskVariablesAsync(key, ct);
        if (await WhyNotAsync(task, vars, ct) == NotYours) throw new ForbiddenException(NotYours);
        var schema = await camunda.GetUserTaskFormAsync(key, ct);
        return new TaskDetailDto(ToDto(task, vars), vars, schema is null ? null : JsonDocument.Parse(schema).RootElement.Clone(), await WhyNotAsync(task, vars, ct));
    }

    public async Task CompleteAsync(string key, CompleteTask input, CancellationToken ct)
    {
        var task = await Find(key, ct);
        var vars = await camunda.GetUserTaskVariablesAsync(key, ct);
        if (await WhyNotAsync(task, vars, ct) is { } why) throw new ForbiddenException(why);
        var values = new Dictionary<string, object?>(input.Values.ToDictionary(x => x.Key, x => (object?)x.Value)) { ["decidedBy"] = me.Id };
        var decision = input.Values.TryGetValue("decision", out var d) && d.ValueKind == JsonValueKind.String ? d.GetString() : null;
        var needsDecision = Bpmn.UserTasks.ApprovalSteps.ContainsKey(task.ElementId) || task.ElementId == Bpmn.UserTasks.Review;
        if (needsDecision && decision is null) throw ValidationFailedException.For("decision", "Choose a decision.");
        if (decision == "reject" && (!input.Values.TryGetValue("comment", out var c) || c.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(c.GetString())))
            throw ValidationFailedException.For("comment", "Say why you reject the request.");
        if (task.ElementId == Bpmn.UserTasks.ManualProvision && !input.Values.ContainsKey("reference"))
            throw ValidationFailedException.For("reference", "Enter the change or ticket reference.");
        values.TryAdd("comment", null);
        if (task.Assignee is null) await camunda.AssignUserTaskAsync(key, me.Id, ct); // group task: claim, then complete
        await camunda.CompleteUserTaskAsync(key, values, ct);
        Decisions.WithLabels(task.ElementId, decision ?? "done").Inc();
    }

    private async Task<string?> WhyNotAsync(UserTaskItem task, IReadOnlyDictionary<string, JsonElement> vars, CancellationToken ct)
    {
        var employee = await db.Employees.FindAsync([me.Id], ct);
        var mine = task.Assignee == me.Id || (task.Assignee is null && (task.CandidateGroups ?? []).Any(g => employee?.IsIn(g) == true));
        if (!mine) return NotYours;
        if (!Bpmn.UserTasks.ApprovalSteps.ContainsKey(task.ElementId)) return null;
        string? S(string name) => vars.TryGetValue(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        return AccessRules.WhyCannotDecide(me.Id, S("requesterId") ?? "", S("beneficiaryId") ?? "",
            Bpmn.UserTasks.ApprovalSteps.Values.Select(step => S($"{step}DecidedBy")));
    }

    private const string NotYours = "This task is not assigned to you.";

    private async Task<UserTaskItem> Find(string key, CancellationToken ct)
    {
        var task = await camunda.GetUserTaskAsync(key, ct);
        if (task is null || task.State != "CREATED") throw new NotFoundException("Task", key);
        return task;
    }

    private static TaskDto ToDto(UserTaskItem t, IReadOnlyDictionary<string, JsonElement> vars)
    {
        string? S(string n) => vars.TryGetValue(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        var summary = S("role") is { } role ? $"{S("beneficiaryName")} – {role} in {S("appName")}" : S("displayName");
        return new TaskDto(t.UserTaskKey, t.Name ?? t.ElementId, t.ElementId, t.ProcessInstanceKey, t.ProcessDefinitionId, t.Assignee, t.CandidateGroups ?? [],
            t.CreationDate, t.DueDate, summary);
    }
}
