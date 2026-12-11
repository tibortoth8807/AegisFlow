using AegisFlow.Camunda;
using AegisFlow.Infrastructure;
using Prometheus;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddCamundaClient(builder.Configuration);
builder.Services.AddAegisFlowInfrastructure(builder.Configuration);
builder.Services.AddJobWorkers(typeof(Program).Assembly);
builder.Services.AddHealthChecks();

var app = builder.Build();
app.MapHealthChecks("/health/live");
app.MapHealthChecks("/health/ready");
app.MapMetrics(); // /metrics for Prometheus
app.MapGet("/", () => "Aegis Flow workers – see /metrics");
await app.RunAsync();
