using AegisFlow.Api.Hosting;
using AegisFlow.Camunda;
using AegisFlow.Infrastructure;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace AegisFlow.IntegrationTests;

/// <summary>
/// The API in-process with a fresh in-memory SQLite database. By default Camunda is <see cref="FakeCamunda"/>;
/// <paramref name="camundaUrl"/> points it (and the workers, which then run in the same host) at a real cluster.
/// </summary>
public sealed class ApiFactory(string? camundaUrl = null, Action<IServiceCollection>? configure = null) : WebApplicationFactory<Program>
{
    private readonly string _db = $"Data Source=flow-{Guid.NewGuid():N};Mode=Memory;Cache=Shared";
    private SqliteConnection? _keepAlive;
    public FakeCamunda Fake { get; } = new();

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        _keepAlive = new SqliteConnection(_db);
        _keepAlive.Open(); // the shared in-memory database lives as long as one connection is open
        builder.UseEnvironment("Testing");
        builder.UseSetting("ConnectionStrings:AegisFlow", _db);
        builder.UseSetting("Database:Provider", "Sqlite");
        builder.UseSetting("Stats:Interval", "00:00:00");
        builder.UseSetting("Camunda:DeployOnStartup", camundaUrl is null ? "false" : "true");
        if (camundaUrl is not null)
        {
            builder.UseSetting("Camunda:RestAddress", camundaUrl);
            builder.UseSetting("Workers:PollTimeout", "00:00:02");
            builder.UseSetting("Workers:BackOff", "00:00:01");
        }
        builder.ConfigureServices(services =>
        {
            if (camundaUrl is null)
            {
                services.RemoveAll<ICamundaClient>();
                services.AddSingleton<ICamundaClient>(Fake);
            }
            else
            {
                // the workers of AegisFlow.Workers, hosted next to the API for the test
                services.AddJobWorkers(typeof(AegisFlow.Workers.Handlers.NotifyHandler).Assembly);
            }
            configure?.Invoke(services);
        });
    }

    public HttpClient As(string employeeId)
    {
        var client = CreateClient();
        client.DefaultRequestHeaders.Add(DemoAuthenticationHandler.Header, employeeId);
        return client;
    }

    public async Task<T> Db<T>(Func<AegisFlowDbContext, Task<T>> query)
    {
        await using var scope = Services.CreateAsyncScope();
        return await query(scope.ServiceProvider.GetRequiredService<AegisFlowDbContext>());
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        _keepAlive?.Dispose();
    }
}

public static class People
{
    public const string Employee = "E10033";     // Ferenc Oláh, Sales Analytics
    public const string Manager = "E10010";      // Anna Oláh, his manager
    public const string CrmOwner = "E10004";     // Gergő Kovács
    public const string Security = "E10006";     // Mia Gruber, security officer
    public const string Admin = "E10007";        // Márton Papp, app admin, owns the VPN
    public const string Hr = "E10002";           // Sándor Lakatos
}
