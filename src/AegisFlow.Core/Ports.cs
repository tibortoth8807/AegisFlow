namespace AegisFlow.Core;

/// <summary>The company directory (LDAP): accounts and the groups that grant roles.</summary>
public interface IDirectoryGateway
{
    Task<string> CreateAccountAsync(Employee employee, CancellationToken ct);
    Task AddToGroupAsync(string group, Employee employee, CancellationToken ct);
    Task RemoveFromGroupAsync(string group, Employee employee, CancellationToken ct);
}

/// <summary>Applications provisioned through their own API (HR Portal, Cloud subscription).</summary>
public interface IApplicationApiGateway
{
    Task GrantAsync(Application app, AppRole role, Employee employee, CancellationToken ct);
    Task RevokeAsync(Application app, AppRole role, Employee employee, CancellationToken ct);
}

public interface IMailSender
{
    Task SendAsync(string toAddress, string subject, string body, CancellationToken ct);
}
