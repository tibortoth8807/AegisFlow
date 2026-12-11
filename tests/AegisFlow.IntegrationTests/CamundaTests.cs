using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace AegisFlow.IntegrationTests;

/// <summary>
/// End to end on the real engine: the models are deployed, the workers poll, people decide through the API.
/// Camunda's search API is eventually consistent, so the tests wait for what they expect instead of asserting at once.
/// Needs Docker (Testcontainers) – category "Camunda", a separate CI job.
/// </summary>
[TestClass]
[TestCategory("Camunda")]
public sealed class CamundaTests
{
    private static string _url = null!;

    [ClassInitialize]
    public static async Task Start(TestContext _) => _url = await CamundaContainer.UrlAsync();

    /// <summary>A directory that can be switched off, to see retries and incidents.</summary>
    private sealed class SwitchableDirectory : IDirectoryGateway
    {
        public volatile bool Down;
        public List<string> Added { get; } = [];
        public Task<string> CreateAccountAsync(Employee e, CancellationToken ct) => Down ? throw new TimeoutException("LDAP down") : Task.FromResult(e.Email.Split('@')[0]);
        public Task AddToGroupAsync(string group, Employee e, CancellationToken ct) { if (Down) throw new TimeoutException("LDAP down"); lock (Added) Added.Add($"{group}:{e.Id}"); return Task.CompletedTask; }
        public Task RemoveFromGroupAsync(string group, Employee e, CancellationToken ct) => Down ? throw new TimeoutException("LDAP down") : Task.CompletedTask;
    }

    private static ApiFactory App(SwitchableDirectory? ldap = null) => new(_url, services =>
    {
        if (ldap is null) return;
        services.RemoveAll<IDirectoryGateway>();
        services.AddSingleton<IDirectoryGateway>(ldap);
    });

    private static async Task<T> Eventually<T>(Func<Task<T?>> probe, string what, int seconds = 60) where T : class
    {
        var until = DateTime.UtcNow.AddSeconds(seconds);
        while (DateTime.UtcNow < until)
        {
            if (await probe() is { } found) return found;
            await Task.Delay(500);
        }
        throw new AssertFailedException($"Timed out waiting for {what}");
    }

    private static Task<JsonNode> TaskFor(ApiFactory app, string who, string elementId, string requestBeneficiaryName) => Eventually(async () =>
    {
        var tasks = await app.As(who).GetFromJsonAsync<JsonArray>("/api/tasks");
        return tasks!.FirstOrDefault(t => (string?)t!["elementId"] == elementId && ((string?)t["summary"] ?? "").StartsWith(requestBeneficiaryName));
    }, $"{elementId} for {who}");

    private static async Task Decide(ApiFactory app, string who, JsonNode task, string decision, string? comment = null)
    {
        var r = await app.As(who).PostAsJsonAsync($"/api/tasks/{task["key"]}/complete", new { values = new { decision, comment } });
        Assert.AreEqual(HttpStatusCode.NoContent, r.StatusCode, await r.Content.ReadAsStringAsync());
    }

    private static async Task<string> Submit(ApiFactory app, string who, object request)
    {
        var r = await app.As(who).PostAsJsonAsync("/api/requests", request);
        Assert.AreEqual(HttpStatusCode.Created, r.StatusCode, await r.Content.ReadAsStringAsync());
        return (string)(await r.Content.ReadFromJsonAsync<JsonObject>())!["id"]!;
    }

    private static Task<AccessRequestRecord> Outcome(ApiFactory app, string id, RequestOutcome outcome) =>
        Eventually(() => app.Db(db => db.Requests.FirstOrDefaultAsync(r => r.Id == id && r.Outcome == outcome)), $"{id} to be {outcome}");

    [TestMethod]
    public async Task Manager_and_owner_approve_the_worker_provisions_and_the_grant_lifecycle_starts()
    {
        var ldap = new SwitchableDirectory();
        using var app = App(ldap);
        var id = await Submit(app, People.Employee, new { appCode = "GIT", role = "Developer", justification = "Contributing to the sales dashboards repository" });
        await Decide(app, People.Manager, await TaskFor(app, People.Manager, Bpmn.UserTasks.ManagerApproval, "Ferenc"), "approve");
        await Decide(app, "E10005", await TaskFor(app, "E10005", Bpmn.UserTasks.OwnerApproval, "Ferenc"), "approve"); // GIT owner
        await Outcome(app, id, RequestOutcome.Granted);
        CollectionAssert.Contains(ldap.Added, $"git-developers:{People.Employee}");
        var grant = await app.Db(db => db.Grants.SingleAsync(g => g.RequestId == id));
        Assert.AreEqual(GrantState.Active, grant.State);

        // the access-grant instance listens for the revocation message
        var revoke = await app.As(People.Admin).PostAsJsonAsync($"/api/requests/{id}/revoke", new { reason = "moved to another team" });
        Assert.AreEqual(HttpStatusCode.Accepted, revoke.StatusCode);
        await Eventually(() => app.Db(db => db.Grants.FirstOrDefaultAsync(g => g.RequestId == id && g.State == GrantState.Ended)), "the grant to end");
        await Eventually(() => app.Db(db => db.Mails.FirstOrDefaultAsync(m => m.RequestId == id && m.Template == "ended")), "the access-ended mail");
    }

    [TestMethod]
    public async Task A_rule_violation_ends_as_not_granted_with_the_reason()
    {
        using var app = App();
        var id = await Submit(app, People.Employee, new { appCode = "ERP", role = "Reporting", justification = "Monthly revenue reconciliation report" });
        var record = await Outcome(app, id, RequestOutcome.Declined);
        StringAssert.Contains(record.OutcomeDetail, "Financial controls for ERP users");
    }

    [TestMethod]
    public async Task A_privileged_role_asked_by_the_manager_skips_the_manager_and_needs_a_security_officer()
    {
        using var app = App(new SwitchableDirectory());
        var id = await Submit(app, People.Manager, new { beneficiaryId = People.Employee, appCode = "CRM", role = "Administrator", justification = "Cleanup of duplicate CRM accounts" });
        await Decide(app, People.CrmOwner, await TaskFor(app, People.CrmOwner, Bpmn.UserTasks.OwnerApproval, "Ferenc"), "approve");
        var security = await TaskFor(app, People.Security, Bpmn.UserTasks.SecurityApproval, "Ferenc");
        await Decide(app, People.Security, security, "approve");
        await Outcome(app, id, RequestOutcome.Granted);
        var grant = await app.Db(db => db.Grants.SingleAsync(g => g.RequestId == id));
        Assert.IsTrue(grant.ExpiresAt <= DateTimeOffset.UtcNow.AddDays(31), "privileged roles: at most 30 days");
    }

    [TestMethod]
    public async Task An_ldap_outage_becomes_an_incident_and_a_retry_after_the_fix_finishes_the_request()
    {
        var ldap = new SwitchableDirectory { Down = true };
        using var app = App(ldap);
        var id = await Submit(app, People.Employee, new { appCode = "DWH", role = "Engineer", justification = "Building the new revenue data mart" });
        await Decide(app, People.Manager, await TaskFor(app, People.Manager, Bpmn.UserTasks.ManagerApproval, "Ferenc"), "approve");
        await Decide(app, "E10014", await TaskFor(app, "E10014", Bpmn.UserTasks.OwnerApproval, "Ferenc"), "approve"); // DWH owner
        var incident = await Eventually(async () =>
        {
            var list = await app.As(People.Admin).GetFromJsonAsync<JsonArray>("/api/incidents");
            return list!.FirstOrDefault(i => (string?)i!["elementId"] == "Task_provision");
        }, "the provisioning incident", seconds: 120);
        StringAssert.Contains((string?)incident["errorMessage"], "LDAP down");
        ldap.Down = false;
        Assert.AreEqual(HttpStatusCode.Accepted, (await app.As(People.Admin).PostAsync($"/api/incidents/{incident["incidentKey"]}/retry", null)).StatusCode);
        await Outcome(app, id, RequestOutcome.Granted);
    }

    [TestMethod]
    public async Task Withdrawing_interrupts_the_process_through_the_event_subprocess()
    {
        using var app = App();
        var id = await Submit(app, People.Employee, new { appCode = "VPN", role = "Standard", justification = "Working from home on Fridays" });
        await TaskFor(app, People.Manager, Bpmn.UserTasks.ManagerApproval, "Ferenc");
        Assert.AreEqual(HttpStatusCode.Accepted, (await app.As(People.Employee).PostAsync($"/api/requests/{id}/withdraw", null)).StatusCode);
        await Outcome(app, id, RequestOutcome.Withdrawn);
    }
}
