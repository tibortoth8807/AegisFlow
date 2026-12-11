namespace AegisFlow.Core;

public enum EmployeeStatus { Preboarding, Active, Left }

public static class Groups
{
    public const string SecurityOfficers = "security-officers";
    public const string AppAdmins = "app-admins";
    public const string Hr = "hr";
}

public sealed class Employee
{
    public required string Id { get; init; }
    public required string Name { get; set; }
    public string Title { get; set; } = "";
    public required string Team { get; set; }
    public string Department { get; set; } = "";
    public string? ManagerId { get; set; }
    /// <summary>"internal" or "external" – the value the decision table reads.</summary>
    public string Type { get; set; } = "internal";
    public required string Email { get; set; }
    public string Location { get; set; } = "";
    public EmployeeStatus Status { get; set; } = EmployeeStatus.Active;
    public DateOnly? StartDate { get; set; }
    public List<string> Groups { get; set; } = [];

    public bool IsIn(string group) => Groups.Contains(group);
}

public enum Provisioning { LdapGroup, Api, Manual }
public enum RoleRisk { Low, Medium, High }

public sealed class Application
{
    public required string Code { get; init; }
    public required string Name { get; set; }
    public string Description { get; set; } = "";
    public required string OwnerId { get; set; }
    public Provisioning Provisioning { get; set; }
    public string? RequiredCourse { get; set; }
    public List<AppRole> Roles { get; set; } = [];

    public AppRole Role(string name) => Roles.FirstOrDefault(r => r.Name == name) ?? throw new NotFoundException("Role", $"{Code}/{name}");
}

public sealed class AppRole
{
    public required string Name { get; set; }
    public string Description { get; set; } = "";
    public bool Privileged { get; set; }
    public int ValidityDays { get; set; } = 365;
    public RoleRisk Risk { get; set; }
    /// <summary>LDAP group that grants the role (LDAP-provisioned applications).</summary>
    public string? Group { get; set; }
}

public enum GrantState { Active, Ended }

public sealed class Grant
{
    public required string Id { get; init; }
    public required string EmployeeId { get; init; }
    public required string AppCode { get; init; }
    public required string Role { get; init; }
    public DateTimeOffset GrantedAt { get; init; }
    public DateTimeOffset? ExpiresAt { get; set; }
    public string? RequestId { get; init; }
    public GrantState State { get; set; } = GrantState.Active;
    public DateTimeOffset? EndedAt { get; set; }
    public string? EndReason { get; set; }
    public string Via { get; init; } = "";

    public void End(DateTimeOffset at, string reason)
    {
        if (State == GrantState.Ended) return; // idempotent: a retried job must not fail here
        State = GrantState.Ended;
        EndedAt = at;
        EndReason = reason;
    }
}

public enum RequestSource { Portal, Onboarding }
public enum RequestOutcome { Pending, Granted, Declined, Withdrawn }

/// <summary>Read model of a request. The truth about where it is lives in Camunda; this keeps what the lists need.</summary>
public sealed class AccessRequestRecord
{
    public required string Id { get; init; }
    public string? ProcessInstanceKey { get; set; }
    public required string RequesterId { get; init; }
    public required string BeneficiaryId { get; init; }
    public required string AppCode { get; init; }
    public required string Role { get; init; }
    public required string Justification { get; init; }
    public DateTimeOffset CreatedAt { get; init; }
    public RequestSource Source { get; init; }
    public RequestOutcome Outcome { get; set; } = RequestOutcome.Pending;
    public string? OutcomeDetail { get; set; }
    public DateTimeOffset? ClosedAt { get; set; }
}

public sealed class Course
{
    public required string Code { get; init; }
    public required string Title { get; set; }
    public bool Mandatory { get; set; }
    public int ValidityMonths { get; set; } = 12;
}

public sealed class TrainingCompletion
{
    public long Id { get; init; }
    public required string EmployeeId { get; init; }
    public required string Course { get; init; }
    public DateTimeOffset CompletedAt { get; init; }
}

public sealed class TrainingAssignment
{
    public long Id { get; init; }
    public required string EmployeeId { get; init; }
    public required string Course { get; init; }
    public DateTimeOffset DueAt { get; init; }
}

public sealed class TeamDefault
{
    public long Id { get; init; }
    public required string Team { get; init; }
    public required string AppCode { get; init; }
    public required string Role { get; init; }
}

public sealed class DirectoryAccount
{
    public required string EmployeeId { get; init; }
    public required string AccountName { get; init; }
    public DateTimeOffset CreatedAt { get; init; }
}

public sealed class SentMail
{
    public long Id { get; init; }
    public DateTimeOffset At { get; init; }
    public required string To { get; init; }
    public required string Subject { get; init; }
    public string Body { get; init; } = "";
    public required string Template { get; init; }
    public string? RequestId { get; init; }
}
