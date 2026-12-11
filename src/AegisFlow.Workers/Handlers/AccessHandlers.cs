using AegisFlow.Camunda;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace AegisFlow.Workers.Handlers;

/// <summary>The authoritative rule check inside the process. A violation is a business outcome: BPMN error, caught by the model.</summary>
[JobType(Bpmn.JobTypes.CheckRequestRules)]
public sealed class CheckRequestRulesHandler(AegisFlowDbContext db, ICamundaClient camunda, TimeProvider time) : IJobHandler
{
    public async Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct)
    {
        var v = job.VariablesAs<AccessRequestVariables>();
        var now = time.GetUtcNow();
        // requests of the onboarding process are started by the call activity: link the read model to the instance here
        if (await db.Requests.FindAsync([v.RequestId], ct) is { ProcessInstanceKey: null } record)
        {
            record.ProcessInstanceKey = job.ProcessInstanceKey;
            await db.SaveChangesAsync(ct);
        }
        var beneficiary = await db.Employees.FindAsync([v.BeneficiaryId], ct) ?? throw Refuse($"Employee {v.BeneficiaryId} does not exist.");
        var app = await db.Applications.FindAsync([v.AppCode], ct) ?? throw Refuse($"Application {v.AppCode} does not exist.");
        var role = app.Roles.FirstOrDefault(r => r.Name == v.Role) ?? throw Refuse($"{app.Name} has no role '{v.Role}'.");

        // open requests come from Camunda itself – the read model can lag behind
        var open = await camunda.SearchProcessInstancesAsync(new ProcessInstanceFilter(Bpmn.Processes.AccessRequest, "ACTIVE"), 500, ct);
        var openOfBeneficiary = await db.Requests
            .Where(r => r.BeneficiaryId == beneficiary.Id && r.Outcome == RequestOutcome.Pending && r.Id != v.RequestId)
            .Select(r => new { r.AppCode, r.Role, r.ProcessInstanceKey })
            .ToListAsync(ct);
        var activeKeys = open.Items.Select(i => i.ProcessInstanceKey).ToHashSet();
        var stillOpen = openOfBeneficiary.Where(r => r.ProcessInstanceKey is null || activeKeys.Contains(r.ProcessInstanceKey)).ToList();

        var course = app.RequiredCourse is null ? null : await db.Courses.FindAsync([app.RequiredCourse], ct);
        var completion = app.RequiredCourse is null ? null : await db.Completions
            .Where(c => c.EmployeeId == beneficiary.Id && c.Course == app.RequiredCourse)
            .OrderByDescending(c => c.CompletedAt).FirstOrDefaultAsync(ct);
        try
        {
            AccessRules.Check(new AccessRules.Facts(
                beneficiary, app, role,
                AlreadyGranted: await db.Grants.AnyAsync(g => g.EmployeeId == beneficiary.Id && g.AppCode == app.Code && g.Role == role.Name && g.State == GrantState.Active, ct),
                OpenRequestsOfBeneficiary: stillOpen.Count,
                SameRequestOpen: stillOpen.Any(r => r.AppCode == app.Code && r.Role == role.Name),
                HasValidRequiredTraining: AccessRules.IsTrainingValid(completion, course, now),
                Onboarding: v.Onboarding));
        }
        catch (RuleViolationException e)
        {
            throw Refuse(course is not null && e.Code == "request.training_required" ? $"{app.Name} requires a valid '{course.Title}' completion." : e.Message);
        }
        return new { rulesCheckedAt = now };
    }

    private static BpmnErrorException Refuse(string reason) => new(Bpmn.Errors.RequestRuleViolation, reason, new { refusalReason = reason });
}

/// <summary>Gives the access: LDAP group or the application's API. Idempotent, so a retried job does no harm.</summary>
[JobType(Bpmn.JobTypes.ProvisionAccess, MaxConcurrentJobs = 16)]
public sealed class ProvisionAccessHandler(AegisFlowDbContext db, IDirectoryGateway ldap, IApplicationApiGateway api, TimeProvider time) : IJobHandler
{
    public async Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct)
    {
        var v = job.VariablesAs<AccessRequestVariables>();
        var (employee, app, role) = await Facts.LoadAsync(db, v.BeneficiaryId, v.AppCode, v.Role, ct);
        switch (app.Provisioning)
        {
            case Provisioning.LdapGroup:
                await ldap.AddToGroupAsync(role.Group ?? throw new InvalidOperationException($"{app.Code}/{role.Name} has no LDAP group."), employee, ct);
                break;
            case Provisioning.Api:
                await api.GrantAsync(app, role, employee, ct);
                break;
        }
        var grant = await Grants.IssueAsync(db, v, Wire.ProvisioningName(app.Provisioning), time.GetUtcNow(), ct);
        return new { grantId = grant.Id, provisionedAt = grant.GrantedAt };
    }
}

/// <summary>Publishes access-granted: the message start event of access-grant takes over (expiry, reviews, revocation).</summary>
[JobType(Bpmn.JobTypes.StartAccessLifecycle)]
public sealed class StartAccessLifecycleHandler(AegisFlowDbContext db, ICamundaClient camunda, TimeProvider time) : IJobHandler
{
    public async Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct)
    {
        var v = job.VariablesAs<AccessRequestVariables>();
        var validDays = (int)double.Parse(job.Variable("validDays") ?? "365", System.Globalization.CultureInfo.InvariantCulture);
        var now = time.GetUtcNow();
        var grant = await Grants.IssueAsync(db, v, job.Variable("grantId") is null ? "manual" : "provisioned", now, ct); // manual provisioning has no grant yet
        grant.ExpiresAt = now.AddDays(validDays);
        var request = await db.Requests.FindAsync([v.RequestId], ct);
        if (request is not null) { request.Outcome = RequestOutcome.Granted; request.ClosedAt = now; }
        await db.SaveChangesAsync(ct);
        await camunda.PublishMessageAsync(Bpmn.Messages.Granted, v.RequestId, new
        {
            v.RequestId, grantId = grant.Id, v.BeneficiaryId, v.BeneficiaryName, v.RequesterId, v.AppCode, v.AppName, v.Role, v.OwnerId,
            v.Provisioning, validDays, v.Privileged,
        }, ct: ct);
        return new { grantId = grant.Id };
    }
}

[JobType(Bpmn.JobTypes.RevokeAccess)]
public sealed class RevokeAccessHandler(AegisFlowDbContext db, IDirectoryGateway ldap, IApplicationApiGateway api, TimeProvider time) : IJobHandler
{
    public async Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct)
    {
        var v = job.VariablesAs<GrantVariables>();
        var (employee, app, role) = await Facts.LoadAsync(db, v.BeneficiaryId, v.AppCode, v.Role, ct);
        switch (app.Provisioning)
        {
            case Provisioning.LdapGroup when role.Group is not null:
                await ldap.RemoveFromGroupAsync(role.Group, employee, ct);
                break;
            case Provisioning.Api:
                await api.RevokeAsync(app, role, employee, ct);
                break;
        }
        var reason = v.RevokedBecause ?? (v.ReviewDecision == "remove" ? "review" : "expired");
        var grant = await db.Grants.FirstOrDefaultAsync(g => g.Id == v.GrantId, ct);
        grant?.End(time.GetUtcNow(), reason);
        await db.SaveChangesAsync(ct);
        return new { revokedAt = time.GetUtcNow() };
    }
}

internal static class Facts
{
    public static async Task<(Employee, Application, AppRole)> LoadAsync(AegisFlowDbContext db, string employeeId, string appCode, string roleName, CancellationToken ct)
    {
        var employee = await db.Employees.FindAsync([employeeId], ct) ?? throw new NotFoundException("Employee", employeeId);
        var app = await db.Applications.FindAsync([appCode], ct) ?? throw new NotFoundException("Application", appCode);
        return (employee, app, app.Role(roleName));
    }
}

internal static class Grants
{
    /// <summary>One active grant per request – a retried job returns the one it created the first time.</summary>
    public static async Task<Grant> IssueAsync(AegisFlowDbContext db, AccessRequestVariables v, string via, DateTimeOffset now, CancellationToken ct)
    {
        var existing = await db.Grants.FirstOrDefaultAsync(g => g.RequestId == v.RequestId && g.State == GrantState.Active, ct);
        if (existing is not null) return existing;
        var grant = new Grant
        {
            Id = $"G-{Guid.NewGuid().ToString("N")[..8].ToUpperInvariant()}", EmployeeId = v.BeneficiaryId, AppCode = v.AppCode, Role = v.Role,
            GrantedAt = now, ExpiresAt = now.AddDays(v.RoleValidityDays), RequestId = v.RequestId, Via = via,
        };
        db.Grants.Add(grant);
        await db.SaveChangesAsync(ct);
        return grant;
    }
}
