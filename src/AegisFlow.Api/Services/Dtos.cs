using System.Text.Json;

namespace AegisFlow.Api.Services;

public sealed record NewRequest(string? BeneficiaryId, string AppCode, string Role, string Justification);
public sealed record RevokeRequest(string Reason);
public sealed record RequestStatus(string Label, string Tone, string? Detail);
public sealed record RequestDto(string Id, string? ProcessInstanceKey, string RequesterId, string BeneficiaryId, string BeneficiaryName, string AppCode, string AppName,
    string Role, bool Privileged, string Justification, DateTimeOffset CreatedAt, string Source, string Outcome, string? OutcomeDetail);
public sealed record RequestDetailDto(RequestDto Request, RequestStatus Status, IReadOnlyList<string> WaitingAt, IReadOnlyList<IncidentDto> Incidents,
    GrantDto? Grant, IReadOnlyDictionary<string, JsonElement> Variables);
public sealed record GrantDto(string Id, string State, DateTimeOffset GrantedAt, DateTimeOffset? ExpiresAt, DateTimeOffset? EndedAt, string? EndReason);
public sealed record IncidentDto(string IncidentKey, string ProcessInstanceKey, string ProcessDefinitionId, string ElementId, string ErrorType, string? ErrorMessage,
    DateTimeOffset? CreationTime, string? JobKey);

public sealed record TaskDto(string Key, string Name, string ElementId, string ProcessInstanceKey, string ProcessDefinitionId, string? Assignee,
    IReadOnlyList<string> CandidateGroups, DateTimeOffset? CreatedAt, DateTimeOffset? DueDate, string? Summary);
public sealed record TaskDetailDto(TaskDto Task, IReadOnlyDictionary<string, JsonElement> Variables, JsonElement? Form, string? CannotComplete);
public sealed record CompleteTask(Dictionary<string, JsonElement> Values);

public sealed record NewJoiner(string Name, string Team, string Type, DateOnly StartDate);
public sealed record JoinerStarted(string EmployeeId, string ProcessInstanceKey, IReadOnlyList<string> RequestIds);
