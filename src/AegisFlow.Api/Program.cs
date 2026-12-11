using System.Text.Json.Serialization;
using AegisFlow.Api.Hosting;
using AegisFlow.Api.Services;
using AegisFlow.Camunda;
using AegisFlow.Infrastructure;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Prometheus;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddCamundaClient(builder.Configuration);
builder.Services.AddAegisFlowInfrastructure(builder.Configuration);
builder.Services.AddScoped<RequestService>();
builder.Services.AddScoped<TaskService>();
builder.Services.AddScoped<JoinerService>();
builder.Services.AddScoped<OperationsService>();
builder.Services.AddHostedService<ProcessDeployer>();
builder.Services.AddHostedService<CamundaStats>();

builder.Services.AddHttpContextAccessor();
builder.Services.AddScoped<ICurrentUser, HttpCurrentUser>();
builder.Services.AddAuthentication(DemoAuthenticationHandler.Scheme)
    .AddScheme<Microsoft.AspNetCore.Authentication.AuthenticationSchemeOptions, DemoAuthenticationHandler>(DemoAuthenticationHandler.Scheme, null);
builder.Services.AddAuthorization(o => o.FallbackPolicy = new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build());

// central exception handling → RFC 9457 problem details
builder.Services.AddProblemDetails();
builder.Services.AddExceptionHandler<AegisFlowExceptionHandler>();
builder.Services.AddControllers()
    .AddJsonOptions(o => o.JsonSerializerOptions.Converters.Add(new JsonStringEnumConverter()))
    .ConfigureApiBehaviorOptions(o => o.InvalidModelStateResponseFactory = ctx =>
    {
        var problem = new ValidationProblemDetails(ctx.ModelState) { Status = 400, Title = "Invalid input", Type = "https://httpstatuses.io/400" };
        problem.Extensions["code"] = "validation";
        problem.Extensions["traceId"] = System.Diagnostics.Activity.Current?.Id ?? ctx.HttpContext.TraceIdentifier;
        return new BadRequestObjectResult(problem) { ContentTypes = { "application/problem+json" } };
    });
builder.Services.AddOpenApi();
builder.Services.AddHealthChecks();
builder.Services.AddCors(o => o.AddDefaultPolicy(p => p
    .WithOrigins(builder.Configuration.GetSection("Cors:Origins").Get<string[]>() ?? []).AllowAnyHeader().AllowAnyMethod()));

var app = builder.Build();

app.UseExceptionHandler();
app.UseStatusCodePages();
app.UseCors();
app.UseHttpMetrics();
app.UseAuthentication();
app.UseAuthorization();

app.MapOpenApi().AllowAnonymous();
app.MapHealthChecks("/health/live").AllowAnonymous();
app.MapHealthChecks("/health/ready").AllowAnonymous();
app.MapMetrics().AllowAnonymous();
app.MapControllers();

await app.Services.PrepareDatabaseAsync(app.Services.GetRequiredService<TimeProvider>());
await app.RunAsync();

/// <summary>Entry point, visible to the integration and performance tests (WebApplicationFactory).</summary>
public partial class Program
{
}
