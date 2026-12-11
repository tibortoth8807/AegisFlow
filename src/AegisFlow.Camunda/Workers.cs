using System.Diagnostics;
using System.Reflection;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace AegisFlow.Camunda;

/// <summary>Marks a handler class with the job type (zeebe:taskDefinition type) it works on.</summary>
[AttributeUsage(AttributeTargets.Class)]
public sealed class JobTypeAttribute(string type) : Attribute
{
    public string Type { get; } = type;
    /// <summary>Jobs this worker handles in parallel (I/O-bound handlers can take more).</summary>
    public int MaxConcurrentJobs { get; init; } = 8;
    /// <summary>How long Camunda keeps the job locked for this worker.</summary>
    public int TimeoutSeconds { get; init; } = 60;
}

/// <summary>
/// One job type, one handler. Return the variables to complete the job with (or null). Throw
/// <see cref="BpmnErrorException"/> for a business outcome the process models (an error boundary event);
/// throw anything else for a technical failure – the runtime retries it with back-off and raises an incident
/// when the retries are used up.
/// </summary>
public interface IJobHandler
{
    Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct);
}

/// <summary>A business outcome: becomes a BPMN error with this code, caught by a boundary event in the model.</summary>
public sealed class BpmnErrorException(string errorCode, string message, object? variables = null) : Exception(message)
{
    public string ErrorCode { get; } = errorCode;
    public object? Variables { get; } = variables;
}

public sealed class WorkerOptions
{
    public const string Section = "Workers";
    public string Name { get; set; } = $"aegisflow-{Environment.MachineName}";
    /// <summary>Long polling: how long the gateway may hold an activation request open.</summary>
    public TimeSpan PollTimeout { get; set; } = TimeSpan.FromSeconds(20);
    /// <summary>First retry back-off; doubles with every failed attempt up to <see cref="MaxBackOff"/>.</summary>
    public TimeSpan BackOff { get; set; } = TimeSpan.FromSeconds(5);
    public TimeSpan MaxBackOff { get; set; } = TimeSpan.FromMinutes(5);
    /// <summary>Retries a job type is configured with in the model (to compute the attempt number for back-off).</summary>
    public int ModelRetries { get; set; } = 5;
    /// <summary>Only these job types (empty = all registered). Lets one deployment scale a single slow worker.</summary>
    public string[] Only { get; set; } = [];
}

public sealed record JobHandlerRegistration(string Type, Type HandlerType, int MaxConcurrentJobs, TimeSpan Timeout);

/// <summary>
/// Polls Camunda for every registered job type and runs the handlers – the worker side of "central exception
/// handling": one place decides what an exception means for the process (complete / BPMN error / fail + retry).
/// </summary>
public sealed class JobWorkerHost(
    ICamundaClient camunda,
    IServiceScopeFactory scopes,
    IEnumerable<JobHandlerRegistration> registrations,
    IOptions<WorkerOptions> options,
    WorkerMetrics metrics,
    ILogger<JobWorkerHost> log) : BackgroundService
{
    protected override Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var only = options.Value.Only;
        var active = registrations.Where(r => only.Length == 0 || only.Contains(r.Type)).ToList();
        log.LogInformation("Job workers started for {Types}", string.Join(", ", active.Select(r => r.Type)));
        return Task.WhenAll(active.Select(r => PollAsync(r, stoppingToken)));
    }

    private async Task PollAsync(JobHandlerRegistration reg, CancellationToken ct)
    {
        using var slots = new SemaphoreSlim(reg.MaxConcurrentJobs);
        var running = new List<Task>();
        var errorDelay = TimeSpan.FromSeconds(1);
        while (!ct.IsCancellationRequested)
        {
            await slots.WaitAsync(ct).ConfigureAwait(false);
            var free = slots.CurrentCount + 1;
            IReadOnlyList<ActivatedJob> jobs;
            try
            {
                jobs = await camunda.ActivateJobsAsync(new JobActivation(reg.Type, options.Value.Name, reg.Timeout, free, options.Value.PollTimeout), ct);
                errorDelay = TimeSpan.FromSeconds(1);
                metrics.Polled(reg.Type, jobs.Count);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { slots.Release(); break; }
            catch (Exception e)
            {
                slots.Release();
                metrics.PollFailed(reg.Type);
                log.LogWarning(e, "Activating {Type} jobs failed; next attempt in {Delay}", reg.Type, errorDelay);
                await Task.Delay(errorDelay, ct).ConfigureAwait(false);
                errorDelay = TimeSpan.FromTicks(Math.Min(errorDelay.Ticks * 2, TimeSpan.FromSeconds(30).Ticks));
                continue;
            }
            if (jobs.Count == 0) { slots.Release(); continue; }
            // one slot is held already; take the rest for the other jobs of this batch
            for (var i = 1; i < jobs.Count; i++) await slots.WaitAsync(ct).ConfigureAwait(false);
            foreach (var job in jobs) running.Add(RunAsync(reg, job, slots, ct));
            running.RemoveAll(t => t.IsCompleted);
        }
        await Task.WhenAll(running).ConfigureAwait(false);
    }

    private async Task RunAsync(JobHandlerRegistration reg, ActivatedJob job, SemaphoreSlim slots, CancellationToken ct)
    {
        await Task.Yield();
        try { await HandleAsync(reg, job, ct); }
        finally { slots.Release(); }
    }

    /// <summary>Handles one job: runs the handler and reports the outcome. Public for tests.</summary>
    public async Task HandleAsync(JobHandlerRegistration reg, ActivatedJob job, CancellationToken ct)
    {
        using var _ = log.BeginScope(new Dictionary<string, object> { ["jobKey"] = job.JobKey, ["jobType"] = job.Type, ["processInstanceKey"] = job.ProcessInstanceKey });
        var watch = Stopwatch.StartNew();
        try
        {
            object? result;
            await using (var scope = scopes.CreateAsyncScope())
            {
                var handler = (IJobHandler)scope.ServiceProvider.GetRequiredService(reg.HandlerType);
                result = await handler.HandleAsync(job, ct);
            }
            await camunda.CompleteJobAsync(job.JobKey, result, ct);
            metrics.Handled(job.Type, "completed", watch.Elapsed);
        }
        catch (BpmnErrorException e)
        {
            log.LogInformation("Job {JobKey} ended with BPMN error {Code}: {Message}", job.JobKey, e.ErrorCode, e.Message);
            await camunda.ThrowErrorAsync(job.JobKey, e.ErrorCode, e.Message, e.Variables, ct);
            metrics.Handled(job.Type, "bpmn_error", watch.Elapsed);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // shutting down: the job times out and another worker picks it up
        }
        catch (Exception e)
        {
            var retries = Math.Max(0, job.Retries - 1);
            var backOff = BackOffFor(job.Retries);
            log.LogWarning(e, "Job {JobKey} failed, {Retries} retries left, next attempt in {BackOff}", job.JobKey, retries, backOff);
            try { await camunda.FailJobAsync(job.JobKey, retries, $"{e.GetType().Name}: {e.Message}", backOff, ct); }
            catch (Exception reportError) { log.LogError(reportError, "Reporting the failure of job {JobKey} failed; it will time out", job.JobKey); }
            metrics.Handled(job.Type, "failed", watch.Elapsed);
        }
    }

    /// <summary>5 s, 10 s, 20 s, ... – the fewer retries left, the longer the wait.</summary>
    public TimeSpan BackOffFor(int retriesLeft)
    {
        var attempt = Math.Max(0, options.Value.ModelRetries - retriesLeft);
        var ticks = options.Value.BackOff.Ticks * Math.Pow(2, attempt);
        return TimeSpan.FromTicks((long)Math.Min(ticks, options.Value.MaxBackOff.Ticks));
    }
}

public static class WorkerRegistration
{
    /// <summary>Registers every IJobHandler with a [JobType] in the assembly, plus the polling host.</summary>
    public static IServiceCollection AddJobWorkers(this IServiceCollection services, Assembly assembly)
    {
        foreach (var type in assembly.GetTypes().Where(t => !t.IsAbstract && typeof(IJobHandler).IsAssignableFrom(t)))
        {
            var attr = type.GetCustomAttribute<JobTypeAttribute>() ?? throw new InvalidOperationException($"{type.Name} needs a [JobType] attribute.");
            services.AddScoped(type);
            services.AddSingleton(new JobHandlerRegistration(attr.Type, type, attr.MaxConcurrentJobs, TimeSpan.FromSeconds(attr.TimeoutSeconds)));
        }
        services.AddSingleton<WorkerMetrics>();
        services.AddHostedService<JobWorkerHost>();
        return services;
    }
}
