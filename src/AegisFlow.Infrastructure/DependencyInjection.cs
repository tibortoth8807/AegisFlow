using AegisFlow.Core;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace AegisFlow.Infrastructure;

public static class DependencyInjection
{
    /// <summary>Database (Database:Provider = Sqlite | Postgres), LDAP, application APIs, mail.</summary>
    public static IServiceCollection AddAegisFlowInfrastructure(this IServiceCollection services, IConfiguration config)
    {
        var provider = config["Database:Provider"] ?? "Sqlite";
        var connection = config.GetConnectionString("AegisFlow") ?? "Data Source=aegisflow.db";
        services.AddDbContext<AegisFlowDbContext>(o =>
        {
            if (provider.Equals("Postgres", StringComparison.OrdinalIgnoreCase)) o.UseNpgsql(connection);
            else o.UseSqlite(connection);
        });
        services.Configure<LdapOptions>(config.GetSection(LdapOptions.Section));
        services.Configure<MailOptions>(config.GetSection(MailOptions.Section));
        if (string.Equals(config[$"{LdapOptions.Section}:Mode"], "Ldap", StringComparison.OrdinalIgnoreCase))
            services.AddSingleton<IDirectoryGateway, LdapDirectoryGateway>();
        else
            services.AddSingleton<IDirectoryGateway, InMemoryDirectoryGateway>();
        services.AddSingleton<IApplicationApiGateway, LoggingApplicationApiGateway>();
        services.AddSingleton<IMailSender, SmtpMailSender>();
        return services;
    }

    /// <summary>Creates the schema (migrations when there are any, otherwise from the model) and seeds the company.</summary>
    public static async Task PrepareDatabaseAsync(this IServiceProvider services, TimeProvider time, CancellationToken ct = default)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AegisFlowDbContext>();
        if (db.Database.GetMigrations().Any()) await db.Database.MigrateAsync(ct);
        else await db.Database.EnsureCreatedAsync(ct);
        await CompanySeeder.SeedAsync(db, time.GetUtcNow(), ct);
    }
}
