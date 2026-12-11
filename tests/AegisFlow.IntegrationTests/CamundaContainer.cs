using DotNet.Testcontainers.Builders;
using DotNet.Testcontainers.Containers;

namespace AegisFlow.IntegrationTests;

/// <summary>
/// A real Camunda 8.10 Orchestration Cluster (Zeebe, Operate, Tasklist in one image) with H2 as secondary storage and
/// no authentication – the lightweight development setup. One container for all tests of the run (it takes ~40 s to start).
/// Set AEGISFLOW_CAMUNDA_URL to use a running cluster instead (e.g. docker compose up camunda).
/// </summary>
public static class CamundaContainer
{
    public const string Image = "camunda/camunda:8.10.0";
    private static readonly SemaphoreSlim Lock = new(1, 1);
    private static IContainer? _container;

    public static async Task<string> UrlAsync()
    {
        if (Environment.GetEnvironmentVariable("AEGISFLOW_CAMUNDA_URL") is { Length: > 0 } url) return url;
        await Lock.WaitAsync();
        try
        {
            if (_container is null)
            {
                _container = new ContainerBuilder()
                    .WithImage(Image)
                    .WithPortBinding(8080, true)
                    .WithPortBinding(9600, true)
                    .WithEnvironment("CAMUNDA_SECURITY_AUTHENTICATION_UNPROTECTEDAPI", "true")
                    .WithEnvironment("CAMUNDA_SECURITY_AUTHORIZATIONS_ENABLED", "false")
                    .WithEnvironment("CAMUNDA_DATA_SECONDARY_STORAGE_TYPE", "rdbms")
                    .WithEnvironment("CAMUNDA_DATA_SECONDARY_STORAGE_RDBMS_URL", "jdbc:h2:mem:camunda;DB_CLOSE_DELAY=-1;MODE=PostgreSQL")
                    .WithEnvironment("CAMUNDA_DATA_SECONDARY_STORAGE_RDBMS_USERNAME", "sa")
                    .WithEnvironment("CAMUNDA_DATA_SECONDARY_STORAGE_RDBMS_PASSWORD", "")
                    .WithWaitStrategy(Wait.ForUnixContainer().UntilHttpRequestIsSucceeded(r => r.ForPort(9600).ForPath("/actuator/health/readiness")))
                    .Build();
                await _container.StartAsync();
            }
            return $"http://{_container.Hostname}:{_container.GetMappedPublicPort(8080)}";
        }
        finally { Lock.Release(); }
    }

    public static async Task StopAsync()
    {
        if (_container is not null) await _container.DisposeAsync();
    }
}

[TestClass]
public static class AssemblyHooks
{
    [AssemblyCleanup]
    public static Task Cleanup() => CamundaContainer.StopAsync();
}
