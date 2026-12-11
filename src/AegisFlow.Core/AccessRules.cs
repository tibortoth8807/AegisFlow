namespace AegisFlow.Core;

/// <summary>
/// The rules of asking for access and of deciding. Pure functions over the facts – used by the API before a process
/// starts (fast feedback), by the check-request-rules worker inside the process (the authoritative check) and by the
/// API again when somebody completes an approval task (four-eyes).
/// </summary>
public static class AccessRules
{
    public const int MinJustificationLength = 15;
    public const int MaxOpenRequests = 5;

    /// <summary>Who may ask for access for whom: yourself, or one of your direct reports.</summary>
    public static void EnsureMayRequestFor(Employee requester, Employee beneficiary)
    {
        if (requester.Id != beneficiary.Id && beneficiary.ManagerId != requester.Id)
            throw new ForbiddenException("You can ask for access for yourself or for your direct reports.");
        if (beneficiary.Status == EmployeeStatus.Left)
            throw new RuleViolationException("request.beneficiary_left", $"{beneficiary.Name} has left the company.");
    }

    public static void ValidateJustification(string? justification)
    {
        if ((justification ?? "").Trim().Length < MinJustificationLength)
            throw ValidationFailedException.For("justification", $"Explain in at least {MinJustificationLength} characters why the access is needed.");
    }

    public sealed record Facts(
        Employee Beneficiary,
        Application App,
        AppRole Role,
        bool AlreadyGranted,
        int OpenRequestsOfBeneficiary,
        bool SameRequestOpen,
        bool HasValidRequiredTraining,
        bool Onboarding);

    /// <summary>The checks of the check-request-rules job. Throws <see cref="RuleViolationException"/> with a message for the requester.</summary>
    public static void Check(Facts f)
    {
        if (f.Beneficiary.Status == EmployeeStatus.Left)
            throw new RuleViolationException("request.beneficiary_left", $"{f.Beneficiary.Name} has left the company.");
        if (f.AlreadyGranted)
            throw new RuleViolationException("request.already_granted", $"{f.Beneficiary.Name} already has {f.Role.Name} in {f.App.Name}.");
        if (f.SameRequestOpen)
            throw new RuleViolationException("request.duplicate", "There is already an open request for this role.");
        if (f.OpenRequestsOfBeneficiary >= MaxOpenRequests)
            throw new RuleViolationException("request.too_many_open", $"{f.Beneficiary.Name} already has {MaxOpenRequests} open requests.");
        if (f.App.RequiredCourse is { } course && !f.Onboarding && !f.HasValidRequiredTraining)
            throw new RuleViolationException("request.training_required", $"{f.App.Name} requires a valid '{course}' training completion.");
    }

    /// <summary>
    /// Four-eyes for approval tasks: nobody decides a request they asked for or that is for them, and nobody decides
    /// two steps of the same request. Camunda assigns the task; this is the part an engine cannot know.
    /// </summary>
    public static string? WhyCannotDecide(string actorId, string requesterId, string beneficiaryId, IEnumerable<string?> earlierDeciders)
    {
        if (actorId == requesterId || actorId == beneficiaryId)
            return "You cannot approve a request you asked for or that is for you.";
        if (earlierDeciders.Any(d => d == actorId))
            return "You already decided an earlier step of this request; another person has to decide this one.";
        return null;
    }

    public static bool IsTrainingValid(TrainingCompletion? completion, Course? course, DateTimeOffset now) =>
        completion is not null && completion.CompletedAt.AddMonths(course?.ValidityMonths ?? 12) > now;
}
