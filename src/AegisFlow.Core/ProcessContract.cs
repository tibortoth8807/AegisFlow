using System.Text.Json.Serialization;

namespace AegisFlow.Core;

/// <summary>
/// Everything the code shares with the BPMN/DMN files in /processes. A unit test parses the models and checks that
/// every job type has a handler, every message is published somewhere and every user task is known here.
/// </summary>
public static class Bpmn
{
    public static class Processes
    {
        public const string AccessRequest = "access-request";
        public const string AccessGrant = "access-grant";
        public const string JoinerOnboarding = "joiner-onboarding";
    }

    public static class JobTypes
    {
        public const string CheckRequestRules = "check-request-rules";
        public const string Notify = "notify";
        public const string ProvisionAccess = "provision-access";
        public const string StartAccessLifecycle = "start-access-lifecycle";
        public const string RevokeAccess = "revoke-access";
        public const string CreateAccount = "create-account";
        public const string AssignTrainings = "assign-trainings";
        public const string ActivateEmployee = "activate-employee";
    }

    public static class Messages
    {
        /// <summary>Correlation key: requestId. Event subprocess of access-request.</summary>
        public const string Withdrawn = "access-request-withdrawn";
        /// <summary>Starts access-grant (message start event); published by the start-access-lifecycle worker.</summary>
        public const string Granted = "access-granted";
        /// <summary>Correlation key: requestId. Ends a granted access before it expires.</summary>
        public const string RevocationRequested = "access-revocation-requested";
    }

    public static class Errors
    {
        public const string RequestRuleViolation = "REQUEST_RULE_VIOLATION";
    }

    /// <summary>User task element ids and the approval step each one stands for.</summary>
    public static class UserTasks
    {
        public const string ManagerApproval = "Task_managerApproval";
        public const string OwnerApproval = "Task_ownerApproval";
        public const string SecurityApproval = "Task_securityApproval";
        public const string ManualProvision = "Task_manualProvision";
        public const string Review = "Task_review";
        public const string Welcome = "Task_welcome";

        public static readonly IReadOnlyDictionary<string, string> ApprovalSteps = new Dictionary<string, string>
        {
            [ManagerApproval] = "manager",
            [OwnerApproval] = "owner",
            [SecurityApproval] = "security",
        };

        public static readonly IReadOnlySet<string> All = new HashSet<string> { ManagerApproval, OwnerApproval, SecurityApproval, ManualProvision, Review, Welcome };
    }

    public static class EndEvents
    {
        public const string Granted = "End_granted";
        public const string Declined = "End_declined";
        public const string Withdrawn = "End_withdrawn";
    }
}

/// <summary>The variables an access-request instance starts with (camelCase in JSON, as the FEEL expressions expect).</summary>
public sealed record AccessRequestVariables
{
    public required string RequestId { get; init; }
    public required string RequesterId { get; init; }
    public required string BeneficiaryId { get; init; }
    public required string BeneficiaryName { get; init; }
    public required string BeneficiaryType { get; init; }
    public string? ManagerId { get; init; }
    public required string AppCode { get; init; }
    public required string AppName { get; init; }
    public required string OwnerId { get; init; }
    public required string Role { get; init; }
    public int RoleValidityDays { get; init; }
    public bool Privileged { get; init; }
    public required string Risk { get; init; }
    public required string Provisioning { get; init; }
    public string? RequiredCourse { get; init; }
    public required string Justification { get; init; }
    public bool RequestedByManager { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Onboarding { get; init; }

    public static AccessRequestVariables For(string requestId, Employee requester, Employee beneficiary, Application app, AppRole role, string justification) => new()
    {
        RequestId = requestId,
        RequesterId = requester.Id,
        BeneficiaryId = beneficiary.Id,
        BeneficiaryName = beneficiary.Name,
        BeneficiaryType = beneficiary.Type,
        ManagerId = beneficiary.ManagerId,
        AppCode = app.Code,
        AppName = app.Name,
        OwnerId = app.OwnerId,
        Role = role.Name,
        RoleValidityDays = role.ValidityDays,
        Privileged = role.Privileged,
        Risk = role.Risk.ToString().ToLowerInvariant(),
        Provisioning = Wire.ProvisioningName(app.Provisioning),
        RequiredCourse = app.RequiredCourse,
        Justification = justification,
        RequestedByManager = requester.Id != beneficiary.Id && beneficiary.ManagerId == requester.Id,
    };
}

/// <summary>One element of defaultAccess (the multi-instance collection of joiner-onboarding).</summary>
public sealed record DefaultAccessItem(string RequestId, string AppCode, string AppName, string OwnerId, string Role, int RoleValidityDays,
    bool Privileged, string Risk, string Provisioning, string? RequiredCourse);

public sealed record JoinerOnboardingVariables(string EmployeeId, string DisplayName, string EmployeeType, string? ManagerId, DateTimeOffset StartDate,
    IReadOnlyList<DefaultAccessItem> DefaultAccess);

/// <summary>How enum values look inside the processes.</summary>
public static class Wire
{
    public static string ProvisioningName(Provisioning p) => p switch
    {
        Core.Provisioning.LdapGroup => "ldap-group",
        Core.Provisioning.Api => "api",
        _ => "manual",
    };

    public static Provisioning ParseProvisioning(string? value) => value switch
    {
        "ldap-group" => Core.Provisioning.LdapGroup,
        "api" => Core.Provisioning.Api,
        _ => Core.Provisioning.Manual,
    };
}

/// <summary>What an access-grant instance knows (the variables of the access-granted message).</summary>
public sealed record GrantVariables
{
    public required string RequestId { get; init; }
    public string? GrantId { get; init; }
    public required string BeneficiaryId { get; init; }
    public string BeneficiaryName { get; init; } = "";
    public string RequesterId { get; init; } = "";
    public required string AppCode { get; init; }
    public string AppName { get; init; } = "";
    public required string Role { get; init; }
    public string OwnerId { get; init; } = "";
    public string Provisioning { get; init; } = "";
    public int ValidDays { get; init; }
    public string? RevokedBecause { get; init; }
    public string? ReviewDecision { get; init; }
}
