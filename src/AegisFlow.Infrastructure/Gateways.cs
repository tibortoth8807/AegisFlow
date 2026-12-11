using System.Collections.Concurrent;
using System.DirectoryServices.Protocols;
using System.Net;
using System.Net.Mail;
using AegisFlow.Core;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace AegisFlow.Infrastructure;

public sealed class LdapOptions
{
    public const string Section = "Ldap";
    /// <summary>InMemory (development) or Ldap.</summary>
    public string Mode { get; set; } = "InMemory";
    public string Server { get; set; } = "localhost:389";
    public string BindDn { get; set; } = "cn=admin,dc=aegis,dc=example";
    public string BindPassword { get; set; } = "";
    public string PeopleDn { get; set; } = "ou=people,dc=aegis,dc=example";
    public string GroupsDn { get; set; } = "ou=groups,dc=aegis,dc=example";
    /// <summary>InMemory only: every call fails, as if the server were down (to see retries and incidents).</summary>
    public bool SimulateOutage { get; set; }
}

/// <summary>Group memberships in memory – for development and the Docker demo without an LDAP server.</summary>
public sealed class InMemoryDirectoryGateway(IOptionsMonitor<LdapOptions> options, ILogger<InMemoryDirectoryGateway> log) : IDirectoryGateway
{
    private static readonly ConcurrentDictionary<string, ConcurrentDictionary<string, bool>> Groups = new();

    public Task<string> CreateAccountAsync(Employee employee, CancellationToken ct)
    {
        Fail();
        var name = employee.Email.Split('@')[0];
        log.LogInformation("Account {Account} created for {Employee}", name, employee.Id);
        return Task.FromResult(name);
    }

    public Task AddToGroupAsync(string group, Employee employee, CancellationToken ct)
    {
        Fail();
        Groups.GetOrAdd(group, _ => new())[employee.Id] = true;
        log.LogInformation("{Employee} added to {Group}", employee.Id, group);
        return Task.CompletedTask;
    }

    public Task RemoveFromGroupAsync(string group, Employee employee, CancellationToken ct)
    {
        Fail();
        if (Groups.TryGetValue(group, out var members)) members.TryRemove(employee.Id, out _);
        log.LogInformation("{Employee} removed from {Group}", employee.Id, group);
        return Task.CompletedTask;
    }

    public static IReadOnlyCollection<string> Members(string group) => Groups.TryGetValue(group, out var m) ? m.Keys.ToList() : [];

    private void Fail()
    {
        if (options.CurrentValue.SimulateOutage) throw new LdapException((int)ResultCode.Unavailable, "LDAP server is not reachable (simulated outage)");
    }
}

/// <summary>Real LDAP: group membership is the member attribute of groupOfNames entries; accounts are created by HR systems upstream.</summary>
public sealed class LdapDirectoryGateway(IOptions<LdapOptions> options, ILogger<LdapDirectoryGateway> log) : IDirectoryGateway
{
    public Task<string> CreateAccountAsync(Employee employee, CancellationToken ct)
    {
        var o = options.Value;
        var uid = employee.Email.Split('@')[0];
        using var ldap = Connect(o);
        var request = new AddRequest($"uid={uid},{o.PeopleDn}",
            new DirectoryAttribute("objectClass", "inetOrgPerson"),
            new DirectoryAttribute("uid", uid),
            new DirectoryAttribute("cn", employee.Name),
            new DirectoryAttribute("sn", employee.Name.Split(' ').Last()),
            new DirectoryAttribute("mail", employee.Email),
            new DirectoryAttribute("employeeNumber", employee.Id));
        try { ldap.SendRequest(request); }
        catch (DirectoryOperationException e) when (e.Response.ResultCode == ResultCode.EntryAlreadyExists) { log.LogInformation("Account {Uid} exists already", uid); }
        return Task.FromResult(uid);
    }

    public Task AddToGroupAsync(string group, Employee employee, CancellationToken ct) => Modify(group, employee, DirectoryAttributeOperation.Add, ResultCode.AttributeOrValueExists);
    public Task RemoveFromGroupAsync(string group, Employee employee, CancellationToken ct) => Modify(group, employee, DirectoryAttributeOperation.Delete, ResultCode.NoSuchAttribute);

    private Task Modify(string group, Employee employee, DirectoryAttributeOperation op, ResultCode alreadyDone)
    {
        var o = options.Value;
        using var ldap = Connect(o);
        var member = $"uid={employee.Email.Split('@')[0]},{o.PeopleDn}";
        var change = new DirectoryAttributeModification { Name = "member", Operation = op };
        change.Add(member);
        try { ldap.SendRequest(new ModifyRequest($"cn={group},{o.GroupsDn}", change)); }
        catch (DirectoryOperationException e) when (e.Response.ResultCode == alreadyDone) { /* idempotent: a retried job finds it done */ }
        log.LogInformation("LDAP {Operation} {Member} in {Group}", op, member, group);
        return Task.CompletedTask;
    }

    private static LdapConnection Connect(LdapOptions o)
    {
        var ldap = new LdapConnection(new LdapDirectoryIdentifier(o.Server), new NetworkCredential(o.BindDn, o.BindPassword), AuthType.Basic);
        ldap.SessionOptions.ProtocolVersion = 3;
        ldap.Timeout = TimeSpan.FromSeconds(10);
        ldap.Bind();
        return ldap;
    }
}

public sealed class LoggingApplicationApiGateway(ILogger<LoggingApplicationApiGateway> log) : IApplicationApiGateway
{
    public Task GrantAsync(Application app, AppRole role, Employee employee, CancellationToken ct)
    {
        log.LogInformation("API {App}: grant {Role} to {Employee}", app.Code, role.Name, employee.Id);
        return Task.CompletedTask;
    }

    public Task RevokeAsync(Application app, AppRole role, Employee employee, CancellationToken ct)
    {
        log.LogInformation("API {App}: revoke {Role} from {Employee}", app.Code, role.Name, employee.Id);
        return Task.CompletedTask;
    }
}

public sealed class MailOptions
{
    public const string Section = "Mail";
    /// <summary>Empty = only log. In Docker Compose: mailpit:1025.</summary>
    public string? SmtpHost { get; set; }
    public int SmtpPort { get; set; } = 25;
    public string From { get; set; } = "aegis-flow@aegis.example";
}

public sealed class SmtpMailSender(IOptions<MailOptions> options, ILogger<SmtpMailSender> log) : IMailSender
{
    public async Task SendAsync(string toAddress, string subject, string body, CancellationToken ct)
    {
        var o = options.Value;
        if (string.IsNullOrEmpty(o.SmtpHost))
        {
            log.LogInformation("Mail to {To}: {Subject}", toAddress, subject);
            return;
        }
        using var smtp = new SmtpClient(o.SmtpHost, o.SmtpPort);
        using var message = new MailMessage(o.From, toAddress, subject, body);
        await smtp.SendMailAsync(message, ct);
    }
}
