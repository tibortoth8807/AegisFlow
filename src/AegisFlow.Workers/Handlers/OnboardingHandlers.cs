using AegisFlow.Camunda;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace AegisFlow.Workers.Handlers;

[JobType(Bpmn.JobTypes.CreateAccount)]
public sealed class CreateAccountHandler(AegisFlowDbContext db, IDirectoryGateway ldap, TimeProvider time) : IJobHandler
{
    public async Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct)
    {
        var employeeId = job.Variable("employeeId")!;
        var existing = await db.Accounts.FindAsync([employeeId], ct);
        if (existing is not null) return new { accountName = existing.AccountName };
        var employee = await db.Employees.FindAsync([employeeId], ct) ?? throw new NotFoundException("Employee", employeeId);
        var name = await ldap.CreateAccountAsync(employee, ct);
        db.Accounts.Add(new DirectoryAccount { EmployeeId = employeeId, AccountName = name, CreatedAt = time.GetUtcNow() });
        await db.SaveChangesAsync(ct);
        return new { accountName = name };
    }
}

[JobType(Bpmn.JobTypes.AssignTrainings)]
public sealed class AssignTrainingsHandler(AegisFlowDbContext db, TimeProvider time) : IJobHandler
{
    public async Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct)
    {
        var employeeId = job.Variable("employeeId")!;
        var start = DateTimeOffset.TryParse(job.Variable("startDate"), out var s) ? s : time.GetUtcNow();
        var mandatory = await db.Courses.Where(c => c.Mandatory).Select(c => c.Code).ToListAsync(ct);
        var assigned = await db.Assignments.Where(a => a.EmployeeId == employeeId).Select(a => a.Course).ToListAsync(ct);
        foreach (var course in mandatory.Except(assigned))
            db.Assignments.Add(new TrainingAssignment { EmployeeId = employeeId, Course = course, DueAt = start.AddDays(30) });
        await db.SaveChangesAsync(ct);
        return new { assignedCourses = mandatory };
    }
}

[JobType(Bpmn.JobTypes.ActivateEmployee)]
public sealed class ActivateEmployeeHandler(AegisFlowDbContext db, TimeProvider time) : IJobHandler
{
    public async Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct)
    {
        var employeeId = job.Variable("employeeId")!;
        var employee = await db.Employees.FindAsync([employeeId], ct) ?? throw new NotFoundException("Employee", employeeId);
        employee.Status = EmployeeStatus.Active;
        await db.SaveChangesAsync(ct);
        return new { activatedAt = time.GetUtcNow() };
    }
}
