using AegisFlow.Camunda;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace AegisFlow.Workers.Handlers;

/// <summary>
/// One worker for every notification of every process; the task header "template" says which one.
/// Also closes the request read model when the outcome is final (declined, withdrawn).
/// </summary>
[JobType(Bpmn.JobTypes.Notify, MaxConcurrentJobs = 16)]
public sealed class NotifyHandler(AegisFlowDbContext db, IMailSender mail, ICamundaClient camunda, TimeProvider time) : IJobHandler
{
    public async Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct)
    {
        var template = job.Header("template");
        var now = time.GetUtcNow();
        var message = await ComposeAsync(job, template, ct);
        foreach (var to in message.Recipients.Distinct())
        {
            var employee = await db.Employees.FindAsync([to], ct);
            if (employee is null) continue;
            await mail.SendAsync(employee.Email, message.Subject, message.Body, ct);
            db.Mails.Add(new SentMail { At = now, To = to, Subject = message.Subject, Body = message.Body, Template = template, RequestId = job.Variable("requestId") });
        }
        if (template is "declined" or "withdrawn" && await db.Requests.FindAsync([job.Variable("requestId")], ct) is { } request)
        {
            request.Outcome = template == "declined" ? RequestOutcome.Declined : RequestOutcome.Withdrawn;
            request.OutcomeDetail = template == "declined" ? message.Body : null;
            request.ClosedAt = now;
        }
        await db.SaveChangesAsync(ct);
        return new Dictionary<string, object> { [$"notified_{template.Replace('-', '_')}"] = now };
    }

    internal sealed record Message(IReadOnlyList<string> Recipients, string Subject, string Body);

    internal async Task<Message> ComposeAsync(ActivatedJob job, string template, CancellationToken ct)
    {
        string V(string name) => job.Variable(name) ?? "";
        var what = $"{V("role")} in {V("appName")}";
        var people = new List<string> { V("beneficiaryId") };
        if (V("requesterId") != V("beneficiaryId") && V("requesterId") != "") people.Add(V("requesterId"));
        if (template.StartsWith("reminder-", StringComparison.Ordinal))
        {
            var step = template["reminder-".Length..];
            var tasks = await camunda.SearchUserTasksAsync(new UserTaskFilter(ProcessInstanceKey: job.ProcessInstanceKey, ElementId: $"Task_{step}Approval"), 1, ct);
            var task = tasks.Items.FirstOrDefault();
            List<string> approvers;
            if (task?.Assignee is { } assignee) approvers = [assignee];
            else
            {
                var groups = task?.CandidateGroups ?? [];
                var active = await db.Employees.Where(e => e.Status == EmployeeStatus.Active).ToListAsync(ct);
                approvers = active.Where(e => groups.Any(e.IsIn)).Select(e => e.Id).ToList();
            }
            return new(approvers, $"Reminder: {V("beneficiaryName")} is waiting for your decision",
                $"{V("beneficiaryName")} asked for {what}: \"{V("justification")}\". The request expires if nobody decides within 7 days.");
        }
        return template switch
        {
            "granted" => new(people, $"Access granted: {what}", $"You can use {what} now. It is valid for {V("validDays")} days."),
            "declined" => new(people, $"Not granted: {what}", V("lastDecision") switch
            {
                "refused" => V("lastComment"),
                "expired" => $"Nobody decided within 7 days ({V("lastStep")} approval).",
                _ => $"Rejected at the {V("lastStep")} approval" + (V("lastComment") is { Length: > 0 } c && c != "null" ? $": {c}" : "."),
            }),
            "withdrawn" => new(people, $"Withdrawn: {what}", "The request was withdrawn. Nothing was granted."),
            "ended" => new(people, $"Access ended: {what}", V("revokedBecause") is { Length: > 0 } r ? $"The access was revoked ({r})."
                : V("reviewDecision") == "remove" ? "The application owner removed the access in the periodic review." : "The access expired."),
            _ => throw new InvalidOperationException($"Unknown notification template '{template}'."),
        };
    }
}
