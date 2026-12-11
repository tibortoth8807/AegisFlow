using System.Diagnostics;
using System.Text.Json;
using AegisFlow.Camunda;
using AegisFlow.Core;
using Microsoft.AspNetCore.Diagnostics;
using Microsoft.AspNetCore.Mvc;

namespace AegisFlow.Api.Hosting;

/// <summary>
/// Central exception handling: every exception that leaves a controller becomes an RFC 9457 problem response with a
/// stable <c>code</c> and the <c>traceId</c>. Camunda's own errors are translated too, so a client never sees a raw
/// 500 because the engine said no.
/// </summary>
public sealed class AegisFlowExceptionHandler(IProblemDetailsService problems, IHostEnvironment env, ILogger<AegisFlowExceptionHandler> log) : IExceptionHandler
{
    public async ValueTask<bool> TryHandleAsync(HttpContext http, Exception exception, CancellationToken ct)
    {
        var (status, title, code) = exception switch
        {
            ValidationFailedException => (400, "Invalid input", "validation"),
            BadHttpRequestException or JsonException => (400, "Malformed request", "bad_request"),
            ForbiddenException e => (403, "Not allowed", e.Code),
            NotFoundException e => (404, "Not found", e.Code),
            StateConflictException e => (409, "Not possible in the current state", e.Code),
            RuleViolationException e => (422, "Business rule violated", e.Code),
            CamundaException { Status: 404 } => (404, "Not found in the process engine", "camunda.not_found"),
            CamundaException { Status: 409 } => (409, "The process engine refused the change", "camunda.conflict"),
            CamundaException { Status: 400 } => (422, "The process engine rejected the request", "camunda.rejected"),
            CamundaException or HttpRequestException => (503, "The process engine is not available", "camunda.unavailable"),
            OperationCanceledException when http.RequestAborted.IsCancellationRequested => (499, "Client closed the request", "cancelled"),
            _ => (500, "Something went wrong", "internal"),
        };

        if (status >= 500) log.LogError(exception, "{Status} on {Method} {Path}", status, http.Request.Method, http.Request.Path);
        else log.LogInformation("{Status} {Code} on {Method} {Path}: {Message}", status, code, http.Request.Method, http.Request.Path, exception.Message);

        var problem = exception is ValidationFailedException v
            ? new ValidationProblemDetails(v.Errors.ToDictionary(x => x.Key, x => x.Value)) { Title = title }
            : new ProblemDetails { Title = title };
        problem.Status = status;
        problem.Type = $"https://httpstatuses.io/{status}";
        problem.Detail = exception switch
        {
            CamundaException c when status < 500 || env.IsDevelopment() => c.Detail ?? c.Title,
            _ when status < 500 || env.IsDevelopment() => exception.Message,
            _ => "The error was logged. Quote the trace id when you report it.",
        };
        problem.Extensions["code"] = code;
        problem.Extensions["traceId"] = Activity.Current?.Id ?? http.TraceIdentifier;

        http.Response.StatusCode = status;
        return await problems.TryWriteAsync(new ProblemDetailsContext { HttpContext = http, ProblemDetails = problem, Exception = exception });
    }
}
