using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using Microsoft.Extensions.Options;

namespace AegisFlow.Camunda;

public sealed class CamundaOptions
{
    public const string Section = "Camunda";

    /// <summary>Base address of the Orchestration Cluster REST API, without /v2 (e.g. http://localhost:8080).</summary>
    public string RestAddress { get; set; } = "http://localhost:8080";
    /// <summary>None (local Docker Compose / Camunda 8 Run), Basic, or OAuth (SaaS, Self-Managed with Identity).</summary>
    public string Auth { get; set; } = "None";
    public string? Username { get; set; }
    public string? Password { get; set; }
    public string? ClientId { get; set; }
    public string? ClientSecret { get; set; }
    public string? OAuthUrl { get; set; }
    public string? Audience { get; set; }
    /// <summary>Deploy the files in /processes when the API starts (development).</summary>
    public bool DeployOnStartup { get; set; }
    public string ProcessesPath { get; set; } = "processes";
}

/// <summary>Adds Basic or OAuth (client credentials, token cached until shortly before it expires) to every request.</summary>
public sealed class CamundaAuthHandler(IOptions<CamundaOptions> options, IHttpClientFactory factory, TimeProvider time) : DelegatingHandler
{
    private readonly SemaphoreSlim _lock = new(1, 1);
    private string? _token;
    private DateTimeOffset _expires;

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var o = options.Value;
        switch (o.Auth.ToLowerInvariant())
        {
            case "basic":
                request.Headers.Authorization = new AuthenticationHeaderValue("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes($"{o.Username}:{o.Password}")));
                break;
            case "oauth":
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", await TokenAsync(o, ct));
                break;
        }
        return await base.SendAsync(request, ct);
    }

    private async Task<string> TokenAsync(CamundaOptions o, CancellationToken ct)
    {
        if (_token is not null && time.GetUtcNow() < _expires) return _token;
        await _lock.WaitAsync(ct);
        try
        {
            if (_token is not null && time.GetUtcNow() < _expires) return _token;
            using var http = factory.CreateClient("camunda-oauth");
            var form = new Dictionary<string, string>
            {
                ["grant_type"] = "client_credentials",
                ["client_id"] = o.ClientId ?? throw new InvalidOperationException("Camunda:ClientId is required for OAuth."),
                ["client_secret"] = o.ClientSecret ?? throw new InvalidOperationException("Camunda:ClientSecret is required for OAuth."),
            };
            if (o.Audience is not null) form["audience"] = o.Audience;
            var response = await http.PostAsync(o.OAuthUrl, new FormUrlEncodedContent(form), ct);
            response.EnsureSuccessStatusCode();
            var token = await response.Content.ReadFromJsonAsync<TokenResponse>(ct) ?? throw new InvalidOperationException("Empty token response.");
            _token = token.access_token;
            _expires = time.GetUtcNow().AddSeconds(Math.Max(30, token.expires_in - 60));
            return _token;
        }
        finally { _lock.Release(); }
    }

    private sealed record TokenResponse(string access_token, int expires_in);
}
