namespace AegisFlow.Core;

/// <summary>Base of every expected failure. <see cref="Code"/> is stable and goes to clients (problem details) and to BPMN errors.</summary>
public abstract class AegisFlowException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

public sealed class ValidationFailedException(IReadOnlyDictionary<string, string[]> errors)
    : AegisFlowException("validation", "One or more fields are invalid.")
{
    public IReadOnlyDictionary<string, string[]> Errors { get; } = errors;

    public static ValidationFailedException For(string field, string message) => new(new Dictionary<string, string[]> { [field] = [message] });
}

public sealed class ForbiddenException(string message) : AegisFlowException("forbidden", message);

public sealed class NotFoundException(string what, string id) : AegisFlowException("not_found", $"{what} '{id}' was not found.");

/// <summary>The thing exists but is in a state where the action makes no sense (already decided, not active...).</summary>
public sealed class StateConflictException(string code, string message) : AegisFlowException(code, message);

/// <summary>A business rule says no. In a worker this becomes a BPMN error the process handles; in the API a 422.</summary>
public sealed class RuleViolationException(string code, string message) : AegisFlowException(code, message);
