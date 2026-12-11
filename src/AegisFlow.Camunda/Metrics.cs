using Prometheus;

namespace AegisFlow.Camunda;

/// <summary>Prometheus metrics of the job workers (scraped from /metrics of the worker host).</summary>
public sealed class WorkerMetrics
{
    private static readonly Counter HandledTotal = Metrics.CreateCounter("aegisflow_jobs_handled_total", "Jobs handled by the workers, by outcome.",
        new CounterConfiguration { LabelNames = ["job_type", "outcome"] });
    private static readonly Histogram Duration = Metrics.CreateHistogram("aegisflow_job_duration_seconds", "Time from activation to reporting the outcome.",
        new HistogramConfiguration { LabelNames = ["job_type"], Buckets = Histogram.ExponentialBuckets(0.005, 2, 14) });
    private static readonly Counter ActivatedTotal = Metrics.CreateCounter("aegisflow_jobs_activated_total", "Jobs activated by polling.",
        new CounterConfiguration { LabelNames = ["job_type"] });
    private static readonly Counter PollErrors = Metrics.CreateCounter("aegisflow_job_poll_errors_total", "Failed activation requests.",
        new CounterConfiguration { LabelNames = ["job_type"] });
    private static readonly Gauge LastPoll = Metrics.CreateGauge("aegisflow_job_last_poll_timestamp_seconds", "When the worker last polled successfully (alert: worker stopped).",
        new GaugeConfiguration { LabelNames = ["job_type"] });

    public void Polled(string type, int jobs)
    {
        ActivatedTotal.WithLabels(type).Inc(jobs);
        LastPoll.WithLabels(type).SetToCurrentTimeUtc();
    }

    public void PollFailed(string type) => PollErrors.WithLabels(type).Inc();

    public void Handled(string type, string outcome, TimeSpan elapsed)
    {
        HandledTotal.WithLabels(type, outcome).Inc();
        Duration.WithLabels(type).Observe(elapsed.TotalSeconds);
    }
}
