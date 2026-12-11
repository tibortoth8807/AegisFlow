using System.Security.Claims;
using System.Text.Encodings.Web;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using Microsoft.AspNetCore.Authentication;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace AegisFlow.Api.Hosting;

/// <summary>
/// Demo sign-in, as in Aegis: the client names the employee in the <c>X-Aegis-User</c> header. In production this
/// is OpenID Connect / JWT; the rest of the API only sees <see cref="ICurrentUser"/>.
/// </summary>
public sealed class DemoAuthenticationHandler(IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder, AegisFlowDbContext db)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    public const string Scheme = "Demo";
    public const string Header = "X-Aegis-User";

    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        if (!Request.Headers.TryGetValue(Header, out var value) || string.IsNullOrWhiteSpace(value)) return AuthenticateResult.NoResult();
        var id = value.ToString().Trim().ToUpperInvariant();
        var e = await db.Employees.AsNoTracking().FirstOrDefaultAsync(x => x.Id == id && x.Status != EmployeeStatus.Left, Context.RequestAborted);
        if (e is null) return AuthenticateResult.Fail($"Unknown or inactive employee {id}.");
        var claims = new List<Claim> { new(ClaimTypes.NameIdentifier, e.Id), new(ClaimTypes.Name, e.Name) };
        claims.AddRange(e.Groups.Select(g => new Claim(ClaimTypes.Role, g)));
        return AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(new ClaimsIdentity(claims, Scheme)), Scheme));
    }
}

public interface ICurrentUser
{
    string Id { get; }
    bool IsIn(string group);
}

public sealed class HttpCurrentUser(IHttpContextAccessor accessor) : ICurrentUser
{
    private ClaimsPrincipal User => accessor.HttpContext?.User is { Identity.IsAuthenticated: true } u ? u : throw new ForbiddenException("Sign in first.");
    public string Id => User.FindFirstValue(ClaimTypes.NameIdentifier)!;
    public bool IsIn(string group) => User.IsInRole(group);
}
