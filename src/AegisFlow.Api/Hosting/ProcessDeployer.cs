using AegisFlow.Camunda;
using Microsoft.Extensions.Options;

namespace AegisFlow.Api.Hosting;

/// <summary>Deploys the BPMN, DMN and form files on start-up (development and the Docker demo). Camunda only creates a new version when a file changed.</summary>
public sealed class ProcessDeployer(ICamundaClient camunda, IOptions<CamundaOptions> options, IHostEnvironment env, ILogger<ProcessDeployer> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        if (!options.Value.DeployOnStartup) return;
        var dir = Path.Combine(env.ContentRootPath, options.Value.ProcessesPath);
        if (!Directory.Exists(dir)) dir = Path.Combine(AppContext.BaseDirectory, options.Value.ProcessesPath);
        var files = Directory.GetFiles(dir).Where(f => f.EndsWith(".bpmn") || f.EndsWith(".dmn") || f.EndsWith(".form")).OrderBy(f => f).ToList();
        for (var attempt = 1; !ct.IsCancellationRequested; attempt++)
        {
            try
            {
                var resources = new List<(string, byte[])>();
                foreach (var f in files) resources.Add((Path.GetFileName(f), await File.ReadAllBytesAsync(f, ct)));
                var result = await camunda.DeployAsync(resources, ct);
                log.LogInformation("Deployed {Count} process files (deployment {Key})", files.Count, result.DeploymentKey);
                return;
            }
            catch (Exception e) when (e is HttpRequestException or CamundaException && attempt < 30)
            {
                log.LogInformation("Camunda is not ready yet ({Message}); retrying deployment", e.Message);
                await Task.Delay(TimeSpan.FromSeconds(5), ct);
            }
        }
    }
}
