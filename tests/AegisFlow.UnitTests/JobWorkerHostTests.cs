using System.Text.Json.Nodes;
using AegisFlow.Camunda;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Moq;

namespace AegisFlow.UnitTests;

/// <summary>The worker's central exception handling: what a handler's result or exception means for the job.</summary>
[TestClass]
public sealed class JobWorkerHostTests
{
    private sealed class Succeeds : IJobHandler { public Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct) => Task.FromResult<object?>(new { done = true }); }
    private sealed class Refuses : IJobHandler { public Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct) => throw new BpmnErrorException("NOPE", "rule says no", new { refusalReason = "x" }); }
    private sealed class Breaks : IJobHandler { public Task<object?> HandleAsync(ActivatedJob job, CancellationToken ct) => throw new TimeoutException("LDAP timed out"); }

    private readonly Mock<ICamundaClient> _camunda = new();

    private JobWorkerHost Host(params Type[] handlers)
    {
        var services = new ServiceCollection();
        foreach (var h in handlers) services.AddScoped(h);
        var options = Options.Create(new WorkerOptions { BackOff = TimeSpan.FromSeconds(5), MaxBackOff = TimeSpan.FromMinutes(1), ModelRetries = 5 });
        return new JobWorkerHost(_camunda.Object, services.BuildServiceProvider().GetRequiredService<IServiceScopeFactory>(), [], options, new WorkerMetrics(), NullLogger<JobWorkerHost>.Instance);
    }

    private static ActivatedJob Job(int retries = 5) => new() { JobKey = "42", Type = "t", ProcessInstanceKey = "7", Retries = retries, Variables = new JsonObject() };
    private static JobHandlerRegistration Reg<T>() => new("t", typeof(T), 1, TimeSpan.FromSeconds(30));

    [TestMethod]
    public async Task A_result_completes_the_job_with_it()
    {
        await Host(typeof(Succeeds)).HandleAsync(Reg<Succeeds>(), Job(), CancellationToken.None);
        _camunda.Verify(c => c.CompleteJobAsync("42", It.Is<object>(o => o.ToString()!.Contains("done = True")), It.IsAny<CancellationToken>()), Times.Once);
        _camunda.Verify(c => c.FailJobAsync(It.IsAny<string>(), It.IsAny<int>(), It.IsAny<string>(), It.IsAny<TimeSpan>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [TestMethod]
    public async Task A_business_outcome_becomes_a_bpmn_error_with_variables()
    {
        await Host(typeof(Refuses)).HandleAsync(Reg<Refuses>(), Job(), CancellationToken.None);
        _camunda.Verify(c => c.ThrowErrorAsync("42", "NOPE", "rule says no", It.IsNotNull<object>(), It.IsAny<CancellationToken>()), Times.Once);
        _camunda.Verify(c => c.CompleteJobAsync(It.IsAny<string>(), It.IsAny<object?>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [TestMethod]
    public async Task A_technical_failure_fails_the_job_with_one_retry_less_and_a_back_off()
    {
        await Host(typeof(Breaks)).HandleAsync(Reg<Breaks>(), Job(retries: 3), CancellationToken.None);
        _camunda.Verify(c => c.FailJobAsync("42", 2, It.Is<string>(m => m.Contains("LDAP timed out")), TimeSpan.FromSeconds(20), It.IsAny<CancellationToken>()), Times.Once);
    }

    [TestMethod]
    public async Task The_last_failure_leaves_zero_retries_so_Camunda_raises_an_incident()
    {
        await Host(typeof(Breaks)).HandleAsync(Reg<Breaks>(), Job(retries: 1), CancellationToken.None);
        _camunda.Verify(c => c.FailJobAsync("42", 0, It.IsAny<string>(), It.IsAny<TimeSpan>(), It.IsAny<CancellationToken>()), Times.Once);
    }

    [TestMethod]
    public void Back_off_doubles_and_is_capped()
    {
        var host = Host();
        CollectionAssert.AreEqual(new[] { 5, 10, 20, 40, 60 }, new[] { 5, 4, 3, 2, 1 }.Select(r => (int)host.BackOffFor(r).TotalSeconds).ToArray());
    }

    [TestMethod]
    public async Task If_reporting_the_failure_fails_too_the_worker_keeps_running()
    {
        _camunda.Setup(c => c.FailJobAsync(It.IsAny<string>(), It.IsAny<int>(), It.IsAny<string>(), It.IsAny<TimeSpan>(), It.IsAny<CancellationToken>()))
            .ThrowsAsync(new HttpRequestException("gateway down"));
        await Host(typeof(Breaks)).HandleAsync(Reg<Breaks>(), Job(), CancellationToken.None); // no exception: the job times out and comes back
    }
}
