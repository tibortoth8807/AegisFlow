using AegisFlow.Api.Hosting;
using AegisFlow.Camunda;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace AegisFlow.Api.Services;

/// <summary>HR registers a joiner: the employee in preboarding, and the onboarding process with the team's default access.</summary>
public sealed class JoinerService(AegisFlowDbContext db, ICamundaClient camunda, ICurrentUser me, TimeProvider time)
{
    public async Task<JoinerStarted> RegisterAsync(NewJoiner input, CancellationToken ct)
    {
        if (!me.IsIn(Groups.Hr)) throw new ForbiddenException("Only HR can register joiners.");
        var parts = (input.Name ?? "").Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length < 2) throw ValidationFailedException.For("name", "Enter the first and last name.");
        if (input.StartDate <= DateOnly.FromDateTime(time.GetUtcNow().UtcDateTime)) throw ValidationFailedException.For("startDate", "The start date has to be in the future.");
        var members = await db.Employees.Where(e => e.Team == input.Team && e.Status != EmployeeStatus.Left).ToListAsync(ct);
        if (members.Count == 0) throw ValidationFailedException.For("team", "Choose a team.");
        var managerId = members.Where(m => m.ManagerId is not null).GroupBy(m => m.ManagerId!).OrderByDescending(g => g.Count()).First().Key;

        var next = (await db.Employees.Select(e => e.Id).ToListAsync(ct)).Select(id => int.Parse(id[1..])).DefaultIfEmpty(10000).Max() + 1;
        var email = $"{parts[0]}.{string.Concat(parts[1..])}".ToLowerInvariant().Normalize(System.Text.NormalizationForm.FormD);
        email = new string(email.Where(c => System.Globalization.CharUnicodeInfo.GetUnicodeCategory(c) != System.Globalization.UnicodeCategory.NonSpacingMark).ToArray()) + "@aegis.example";
        var employee = new Employee
        {
            Id = $"E{next}", Name = string.Join(' ', parts), Title = "New joiner", Team = input.Team, Department = members[0].Department, ManagerId = managerId,
            Type = input.Type == "external" ? "external" : "internal", Email = email, Location = members[0].Location, Status = EmployeeStatus.Preboarding, StartDate = input.StartDate,
        };
        db.Employees.Add(employee);

        var defaults = await db.TeamDefaults.Where(d => d.Team == input.Team).ToListAsync(ct);
        var items = new List<DefaultAccessItem>();
        foreach (var d in defaults)
        {
            var app = await db.Applications.FindAsync([d.AppCode], ct);
            var role = app?.Roles.FirstOrDefault(r => r.Name == d.Role);
            if (app is null || role is null) continue;
            var id = RequestService.NewRequestId();
            db.Requests.Add(new AccessRequestRecord
            {
                Id = id, RequesterId = managerId, BeneficiaryId = employee.Id, AppCode = app.Code, Role = role.Name,
                Justification = "Default access of the team for a new joiner", CreatedAt = time.GetUtcNow(), Source = RequestSource.Onboarding,
            });
            items.Add(new DefaultAccessItem(id, app.Code, app.Name, app.OwnerId, role.Name, role.ValidityDays, role.Privileged,
                role.Risk.ToString().ToLowerInvariant(), Wire.ProvisioningName(app.Provisioning), app.RequiredCourse));
        }
        await db.SaveChangesAsync(ct);

        var start = new DateTimeOffset(input.StartDate.ToDateTime(new TimeOnly(8, 0)), TimeSpan.Zero);
        var created = await camunda.CreateProcessInstanceAsync(Bpmn.Processes.JoinerOnboarding,
            new JoinerOnboardingVariables(employee.Id, employee.Name, employee.Type, managerId, start, items), ["hr"], ct);
        return new JoinerStarted(employee.Id, created.ProcessInstanceKey, items.Select(i => i.RequestId).ToList());
    }
}

/// <summary>Incidents for administrators: list and retry (more retries for the job, then resolve).</summary>
public sealed class OperationsService(ICamundaClient camunda, ICurrentUser me)
{
    public async Task<IReadOnlyList<IncidentDto>> IncidentsAsync(CancellationToken ct)
    {
        EnsureAdmin();
        return (await camunda.SearchIncidentsAsync(new IncidentFilter(), 200, ct)).Items.Select(RequestService.ToDto).ToList();
    }

    public async Task RetryAsync(string incidentKey, CancellationToken ct)
    {
        EnsureAdmin();
        var incident = (await camunda.SearchIncidentsAsync(new IncidentFilter(State: null), 500, ct)).Items.FirstOrDefault(i => i.IncidentKey == incidentKey)
            ?? throw new NotFoundException("Incident", incidentKey);
        if (incident.State != "ACTIVE") throw new StateConflictException("incident.resolved", "The incident is already resolved.");
        if (incident.JobKey is { } job) await camunda.UpdateJobRetriesAsync(job, 3, ct);
        await camunda.ResolveIncidentAsync(incidentKey, ct);
    }

    private void EnsureAdmin()
    {
        if (!me.IsIn(Groups.AppAdmins)) throw new ForbiddenException("Only IT administrators can see and retry incidents.");
    }
}
