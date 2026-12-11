using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace AegisFlow.Camunda;

public static class ServiceCollectionExtensions
{
    public static IServiceCollection AddCamundaClient(this IServiceCollection services, IConfiguration configuration)
    {
        services.Configure<CamundaOptions>(configuration.GetSection(CamundaOptions.Section));
        services.Configure<WorkerOptions>(configuration.GetSection(WorkerOptions.Section));
        services.AddSingleton(TimeProvider.System);
        services.AddTransient<CamundaAuthHandler>();
        services.AddHttpClient("camunda-oauth");
        services.AddHttpClient<ICamundaClient, CamundaRestClient>((sp, http) =>
            {
                var o = sp.GetRequiredService<IOptions<CamundaOptions>>().Value;
                http.BaseAddress = new Uri(o.RestAddress.TrimEnd('/') + "/");
                // long-polling activation requests stay open up to the poll timeout
                http.Timeout = TimeSpan.FromSeconds(60);
            })
            .AddHttpMessageHandler<CamundaAuthHandler>();
        return services;
    }
}
