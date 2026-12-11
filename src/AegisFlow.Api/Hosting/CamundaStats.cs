using AegisFlow.Camunda;
using AegisFlow.Core;
using Prometheus;

namespace AegisFlow.Api.Hosting;

/// <summary>
/// Business-level gauges from Camunda's search API for the Grafana dashboard: running instances per process, open
/// user tasks, active incidents. (Camunda exports its own engine metrics at :9600/actuator/prometheus as well.)
/// </summary>
public sealed class CamundaStats(ICamundaClient camunda, IConfiguration config, ILogger<CamundaStats> log) : BackgroundService
{
    private static readonly Gauge Running = Metrics.CreateGauge("aegisflow_camunda_process_instances_active", "Running process instances.", new GaugeConfiguration { LabelNames = ["process"] });
    private static readonly Gauge Tasks = Metrics.CreateGauge("aegisflow_camunda_user_tasks_open", "Open user tasks.");
    private static readonly Gauge Incidents = Metrics.CreateGauge("aegisflow_camunda_incidents_active", "Active incidents.");
    private static readonly Gauge OldestApproval = Metrics.CreateGauge("aegisflow_camunda_oldest_open_task_age_seconds", "Age of the oldest open user task.");

    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        var every = config.GetValue("Stats:Interval", TimeSpan.FromSeconds(15));
        if (every <= TimeSpan.Zero) return;
        using var timer = new PeriodicTimer(every);
        do
        {
            try
            {
                foreach (var p in new[] { Bpmn.Processes.AccessRequest, Bpmn.Processes.AccessGrant, Bpmn.Processes.JoinerOnboarding })
                    Running.WithLabels(p).Set((await camunda.SearchProcessInstancesAsync(new ProcessInstanceFilter(p, "ACTIVE"), 1, ct)).Page.TotalItems);
                var tasks = await camunda.SearchUserTasksAsync(new UserTaskFilter(), 1, ct);
                Tasks.Set(tasks.Page.TotalItems);
                OldestApproval.Set(tasks.Items.FirstOrDefault()?.CreationDate is { } d ? (DateTimeOffset.UtcNow - d).TotalSeconds : 0);
                Incidents.Set((await camunda.SearchIncidentsAsync(new IncidentFilter(), 1, ct)).Page.TotalItems);
            }
            catch (Exception e) when (e is not OperationCanceledException) { log.LogDebug(e, "Reading Camunda statistics failed"); }
        } while (await timer.WaitForNextTickAsync(ct));
    }
}
