using System.Text.Json;
using AegisFlow.Api.Hosting;
using AegisFlow.Camunda;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Prometheus;

namespace AegisFlow.Api.Services;

/// <summary>Access requests: checks who may ask, starts the process, answers "where is my request" from Camunda.</summary>
public sealed class RequestService(AegisFlowDbContext db, ICamundaClient camunda, ICurrentUser me, TimeProvider time)
{
    private static readonly Counter Started = Metrics.CreateCounter("aegisflow_process_instances_started_total", "Process instances started by the API.",
        new CounterConfiguration { LabelNames = ["process"] });
    private static readonly Counter Published = Metrics.CreateCounter("aegisflow_messages_published_total", "Messages published by the API.",
        new CounterConfiguration { LabelNames = ["name"] });

    public async Task<RequestDto> SubmitAsync(NewRequest input, CancellationToken ct)
    {
        var requester = await FindEmployee(me.Id, ct);
        var beneficiary = await FindEmployee(input.BeneficiaryId ?? me.Id, ct);
        AccessRules.EnsureMayRequestFor(requester, beneficiary);
        AccessRules.ValidateJustification(input.Justification);
        var app = await db.Applications.FindAsync([input.AppCode], ct) ?? throw ValidationFailedException.For("appCode", "Choose an application.");
        var role = app.Roles.FirstOrDefault(r => r.Name == input.Role) ?? throw ValidationFailedException.For("role", $"{app.Name} has no role '{input.Role}'.");

        var record = new AccessRequestRecord
        {
            Id = NewRequestId(), RequesterId = requester.Id, BeneficiaryId = beneficiary.Id, AppCode = app.Code, Role = role.Name,
            Justification = input.Justification.Trim(), CreatedAt = time.GetUtcNow(), Source = RequestSource.Portal,
        };
        db.Requests.Add(record);
        await db.SaveChangesAsync(ct);
        var created = await camunda.CreateProcessInstanceAsync(Bpmn.Processes.AccessRequest,
            AccessRequestVariables.For(record.Id, requester, beneficiary, app, role, record.Justification), ["portal"], ct);
        record.ProcessInstanceKey = created.ProcessInstanceKey;
        await db.SaveChangesAsync(ct);
        Started.WithLabels(Bpmn.Processes.AccessRequest).Inc();
        return await ToDtoAsync(record, ct);
    }

    public async Task<IReadOnlyList<RequestDto>> MineAsync(bool team, CancellationToken ct)
    {
        var reports = team ? await db.Employees.Where(e => e.ManagerId == me.Id).Select(e => e.Id).ToListAsync(ct) : [];
        var records = await db.Requests
            .Where(r => team ? reports.Contains(r.BeneficiaryId) : r.BeneficiaryId == me.Id || r.RequesterId == me.Id)
            .OrderByDescending(r => r.CreatedAt).Take(100).ToListAsync(ct);
        var list = new List<RequestDto>();
        foreach (var r in records) list.Add(await ToDtoAsync(r, ct));
        return list;
    }

    public async Task<RequestDetailDto> GetAsync(string id, CancellationToken ct)
    {
        var record = await Record(id, ct);
        await EnsureMaySeeAsync(record, ct);
        var grant = await db.Grants.Where(g => g.RequestId == id).OrderByDescending(g => g.GrantedAt).FirstOrDefaultAsync(ct);
        IReadOnlyList<string> waiting = [];
        IReadOnlyList<IncidentDto> incidents = [];
        IReadOnlyDictionary<string, JsonElement> variables = new Dictionary<string, JsonElement>();
        if (record.ProcessInstanceKey is { } key)
        {
            var active = await camunda.SearchElementInstancesAsync(key, activeOnly: true, ct);
            waiting = active.Items.Where(e => e.Type is not "PROCESS" and not "MULTI_INSTANCE_BODY").Select(e => e.ElementName ?? e.ElementId).Distinct().ToList();
            incidents = (await camunda.SearchIncidentsAsync(new IncidentFilter(ProcessInstanceKey: key), 20, ct)).Items.Select(ToDto).ToList();
            variables = await camunda.GetVariablesAsync(key, ct);
        }
        var status = Status(record, grant, waiting, incidents);
        return new RequestDetailDto(await ToDtoAsync(record, ct), status, waiting, incidents,
            grant is null ? null : new GrantDto(grant.Id, grant.State.ToString(), grant.GrantedAt, grant.ExpiresAt, grant.EndedAt, grant.EndReason), variables);
    }

    public static RequestStatus Status(AccessRequestRecord r, Grant? grant, IReadOnlyList<string> waiting, IReadOnlyList<IncidentDto> incidents) => r.Outcome switch
    {
        RequestOutcome.Pending when incidents.Count > 0 => new("Stuck", "alert", incidents[0].ErrorMessage),
        RequestOutcome.Pending when waiting.Count > 0 => new(waiting[0], "wait", null),
        RequestOutcome.Pending => new("In progress", "wait", null),
        RequestOutcome.Declined => new("Not granted", "bad", r.OutcomeDetail),
        RequestOutcome.Withdrawn => new("Withdrawn", "off", null),
        _ when grant?.State == GrantState.Ended => new("Ended", "off", grant.EndReason),
        _ => new("Active", "ok", grant?.ExpiresAt is { } e ? $"until {e:yyyy-MM-dd}" : null),
    };

    public async Task WithdrawAsync(string id, CancellationToken ct)
    {
        var record = await Record(id, ct);
        if (me.Id != record.RequesterId && me.Id != record.BeneficiaryId) throw new ForbiddenException("Only the requester can withdraw a request.");
        if (record.Outcome != RequestOutcome.Pending) throw new StateConflictException("request.decided", "The request is already decided.");
        await camunda.PublishMessageAsync(Bpmn.Messages.Withdrawn, id, new { withdrawnBy = me.Id }, ct: ct);
        Published.WithLabels(Bpmn.Messages.Withdrawn).Inc();
    }

    public async Task RevokeAsync(string id, RevokeRequest input, CancellationToken ct)
    {
        var record = await Record(id, ct);
        var app = await db.Applications.FindAsync([record.AppCode], ct);
        var beneficiary = await db.Employees.FindAsync([record.BeneficiaryId], ct);
        var allowed = me.IsIn(Groups.AppAdmins) || app?.OwnerId == me.Id || beneficiary?.ManagerId == me.Id || me.Id == record.BeneficiaryId;
        if (!allowed) throw new ForbiddenException("Only the application owner, the manager, an administrator or the person can end this access.");
        if (!await db.Grants.AnyAsync(g => g.RequestId == id && g.State == GrantState.Active, ct)) throw new StateConflictException("grant.not_active", "This access is not active.");
        if (string.IsNullOrWhiteSpace(input.Reason)) throw ValidationFailedException.For("reason", "Say why the access ends.");
        await camunda.PublishMessageAsync(Bpmn.Messages.RevocationRequested, id, new { revokedBecause = input.Reason.Trim(), revokedBy = me.Id }, ct: ct);
        Published.WithLabels(Bpmn.Messages.RevocationRequested).Inc();
    }

    internal static string NewRequestId() => $"R-{Guid.NewGuid().ToString("N")[..6].ToUpperInvariant()}";

    private async Task EnsureMaySeeAsync(AccessRequestRecord r, CancellationToken ct)
    {
        if (me.Id == r.RequesterId || me.Id == r.BeneficiaryId || me.IsIn(Groups.AppAdmins) || me.IsIn(Groups.SecurityOfficers)) return;
        var beneficiary = await db.Employees.FindAsync([r.BeneficiaryId], ct);
        var app = await db.Applications.FindAsync([r.AppCode], ct);
        if (beneficiary?.ManagerId == me.Id || app?.OwnerId == me.Id) return;
        throw new ForbiddenException("You cannot see this request.");
    }

    private async Task<RequestDto> ToDtoAsync(AccessRequestRecord r, CancellationToken ct)
    {
        var app = await db.Applications.FindAsync([r.AppCode], ct);
        var beneficiary = await db.Employees.FindAsync([r.BeneficiaryId], ct);
        return new RequestDto(r.Id, r.ProcessInstanceKey, r.RequesterId, r.BeneficiaryId, beneficiary?.Name ?? r.BeneficiaryId, r.AppCode, app?.Name ?? r.AppCode,
            r.Role, app?.Roles.FirstOrDefault(x => x.Name == r.Role)?.Privileged ?? false, r.Justification, r.CreatedAt, r.Source.ToString(), r.Outcome.ToString(), r.OutcomeDetail);
    }

    internal static IncidentDto ToDto(IncidentItem i) => new(i.IncidentKey, i.ProcessInstanceKey, i.ProcessDefinitionId, i.ElementId, i.ErrorType, i.ErrorMessage, i.CreationTime, i.JobKey);

    private async Task<Employee> FindEmployee(string id, CancellationToken ct) => await db.Employees.FindAsync([id], ct) ?? throw new NotFoundException("Employee", id);
    private async Task<AccessRequestRecord> Record(string id, CancellationToken ct) => await db.Requests.FindAsync([id], ct) ?? throw new NotFoundException("Request", id);
}
