using System.Text.Json;
using System.Text.Json.Nodes;
using AegisFlow.Camunda;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using AegisFlow.Workers.Handlers;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Moq;

namespace AegisFlow.UnitTests;

/// <summary>The job handlers against an in-memory SQLite copy of the company; Camunda, LDAP and mail are mocks.</summary>
[TestClass]
public sealed class HandlerTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 14, 9, 0, 0, TimeSpan.Zero);
    private SqliteConnection _connection = null!;
    private AegisFlowDbContext _db = null!;
    private readonly Mock<ICamundaClient> _camunda = new();
    private readonly Mock<IDirectoryGateway> _ldap = new();
    private readonly Mock<IApplicationApiGateway> _api = new();
    private readonly Mock<IMailSender> _mail = new();
    private readonly FixedTime _time = new(Now);

    private sealed class FixedTime(DateTimeOffset now) : TimeProvider { public override DateTimeOffset GetUtcNow() => now; }

    [TestInitialize]
    public async Task Init()
    {
        _connection = new SqliteConnection("Data Source=:memory:");
        await _connection.OpenAsync();
        _db = new AegisFlowDbContext(new DbContextOptionsBuilder<AegisFlowDbContext>().UseSqlite(_connection).Options);
        await _db.Database.EnsureCreatedAsync();
        await CompanySeeder.SeedAsync(_db, Now);
        _camunda.Setup(c => c.SearchProcessInstancesAsync(It.IsAny<ProcessInstanceFilter>(), It.IsAny<int>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new SearchResult<ProcessInstanceItem>([], new SearchPage(0)));
    }

    [TestCleanup]
    public async Task Cleanup() { await _db.DisposeAsync(); await _connection.DisposeAsync(); }

    private static ActivatedJob Job(string type, object variables, Dictionary<string, string>? headers = null, int retries = 3) => new()
    {
        JobKey = "1", Type = type, ProcessInstanceKey = "2251799813685300", Retries = retries, CustomHeaders = headers ?? [],
        Variables = JsonSerializer.SerializeToNode(variables, CamundaJson.Options)!.AsObject(),
    };

    private async Task<AccessRequestVariables> RequestVars(string requester, string beneficiary, string app, string role, string id = "R-TEST01")
    {
        var r = await _db.Employees.FindAsync(requester);
        var b = await _db.Employees.FindAsync(beneficiary);
        var a = await _db.Applications.FindAsync(app);
        return AccessRequestVariables.For(id, r!, b!, a!, a!.Role(role), "Weekly pipeline review with the team");
    }

    [TestMethod]
    public async Task Rules_refuse_without_the_required_training_as_a_bpmn_error()
    {
        // E10033 has no Financial controls (FIN-210) completion
        var job = Job(Bpmn.JobTypes.CheckRequestRules, await RequestVars("E10033", "E10033", "ERP", "Reporting"));
        var handler = new CheckRequestRulesHandler(_db, _camunda.Object, _time);
        var e = await Assert.ThrowsExceptionAsync<BpmnErrorException>(() => handler.HandleAsync(job, default));
        Assert.AreEqual(Bpmn.Errors.RequestRuleViolation, e.ErrorCode);
        StringAssert.Contains(e.Message, "Financial controls for ERP users");
        StringAssert.Contains(JsonSerializer.Serialize(e.Variables), "refusalReason");
    }

    [TestMethod]
    public async Task Rules_refuse_what_is_already_granted_and_pass_otherwise()
    {
        var handler = new CheckRequestRulesHandler(_db, _camunda.Object, _time);
        var granted = Job(Bpmn.JobTypes.CheckRequestRules, await RequestVars("E10033", "E10033", "CRM", "Reader"));
        var e = await Assert.ThrowsExceptionAsync<BpmnErrorException>(() => handler.HandleAsync(granted, default));
        StringAssert.Contains(e.Message, "already has Reader");
        var fine = Job(Bpmn.JobTypes.CheckRequestRules, await RequestVars("E10033", "E10033", "CRM", "Sales user"));
        Assert.IsNotNull(await handler.HandleAsync(fine, default));
    }

    [TestMethod]
    public async Task Rules_link_an_onboarding_request_to_its_process_instance()
    {
        _db.Requests.Add(new AccessRequestRecord { Id = "R-ONB001", RequesterId = "E10010", BeneficiaryId = "E10033", AppCode = "CRM", Role = "Sales user", Justification = "Default access", Source = RequestSource.Onboarding });
        await _db.SaveChangesAsync();
        var v = await RequestVars("E10010", "E10033", "CRM", "Sales user", "R-ONB001") with { Onboarding = true };
        await new CheckRequestRulesHandler(_db, _camunda.Object, _time).HandleAsync(Job(Bpmn.JobTypes.CheckRequestRules, v), default);
        Assert.AreEqual("2251799813685300", (await _db.Requests.FindAsync("R-ONB001"))!.ProcessInstanceKey);
    }

    [TestMethod]
    public async Task Provisioning_adds_the_ldap_group_and_is_idempotent()
    {
        var job = Job(Bpmn.JobTypes.ProvisionAccess, await RequestVars("E10033", "E10033", "GIT", "Developer"));
        var handler = new ProvisionAccessHandler(_db, _ldap.Object, _api.Object, _time);
        await handler.HandleAsync(job, default);
        await handler.HandleAsync(job, default); // a retried job (e.g. completion got lost) must not grant twice
        _ldap.Verify(l => l.AddToGroupAsync("git-developers", It.Is<Employee>(e => e.Id == "E10033"), It.IsAny<CancellationToken>()), Times.Exactly(2));
        Assert.AreEqual(1, await _db.Grants.CountAsync(g => g.RequestId == "R-TEST01"));
    }

    [TestMethod]
    public async Task An_ldap_failure_is_left_to_the_worker_runtime()
    {
        _ldap.Setup(l => l.AddToGroupAsync(It.IsAny<string>(), It.IsAny<Employee>(), It.IsAny<CancellationToken>())).ThrowsAsync(new TimeoutException("ldap"));
        var job = Job(Bpmn.JobTypes.ProvisionAccess, await RequestVars("E10033", "E10033", "GIT", "Developer"));
        await Assert.ThrowsExceptionAsync<TimeoutException>(() => new ProvisionAccessHandler(_db, _ldap.Object, _api.Object, _time).HandleAsync(job, default));
        Assert.AreEqual(0, await _db.Grants.CountAsync(g => g.RequestId == "R-TEST01"), "nothing is recorded when the directory did not change");
    }

    [TestMethod]
    public async Task Starting_the_lifecycle_publishes_access_granted_with_the_request_as_key()
    {
        var v = await RequestVars("E10033", "E10033", "ERP", "Reporting");
        var job = Job(Bpmn.JobTypes.StartAccessLifecycle, v);
        job.Variables["validDays"] = 90;
        await new StartAccessLifecycleHandler(_db, _camunda.Object, _time).HandleAsync(job, default);
        _camunda.Verify(c => c.PublishMessageAsync(Bpmn.Messages.Granted, "R-TEST01", It.IsAny<object>(), null, It.IsAny<CancellationToken>()), Times.Once);
        var grant = await _db.Grants.SingleAsync(g => g.RequestId == "R-TEST01");
        Assert.AreEqual("manual", grant.Via);
        Assert.AreEqual(Now.AddDays(90), grant.ExpiresAt);
    }

    [TestMethod]
    public async Task Notify_declined_explains_why_and_closes_the_request()
    {
        _db.Requests.Add(new AccessRequestRecord { Id = "R-TEST01", RequesterId = "E10033", BeneficiaryId = "E10033", AppCode = "CRM", Role = "Sales user", Justification = "x" });
        await _db.SaveChangesAsync();
        var vars = JsonSerializer.SerializeToNode(await RequestVars("E10033", "E10033", "CRM", "Sales user"), CamundaJson.Options)!.AsObject();
        vars["lastDecision"] = "reject"; vars["lastStep"] = "owner"; vars["lastComment"] = "Ask for Reader instead";
        var job = Job(Bpmn.JobTypes.Notify, vars, new() { ["template"] = "declined" });
        await new NotifyHandler(_db, _mail.Object, _camunda.Object, _time).HandleAsync(job, default);
        _mail.Verify(m => m.SendAsync("ferenc.olah@aegis.example", "Not granted: Sales user in Customer CRM", "Rejected at the owner approval: Ask for Reader instead", It.IsAny<CancellationToken>()));
        var record = await _db.Requests.FindAsync("R-TEST01");
        Assert.AreEqual(RequestOutcome.Declined, record!.Outcome);
    }

    [TestMethod]
    public async Task A_reminder_goes_to_the_security_officers_when_the_task_belongs_to_the_group()
    {
        _camunda.Setup(c => c.SearchUserTasksAsync(It.IsAny<UserTaskFilter>(), It.IsAny<int>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new SearchResult<UserTaskItem>([new UserTaskItem("9", "Security approval", Bpmn.UserTasks.SecurityApproval, "2251799813685300", "access-request", "CREATED", null, [Groups.SecurityOfficers], Now, null, null)], new SearchPage(1)));
        var vars = JsonSerializer.SerializeToNode(await RequestVars("E10033", "E10033", "CRM", "Administrator"), CamundaJson.Options)!.AsObject();
        var handler = new NotifyHandler(_db, _mail.Object, _camunda.Object, _time);
        var message = await handler.ComposeAsync(Job(Bpmn.JobTypes.Notify, vars), "reminder-security", default);
        var officers = (await _db.Employees.ToListAsync()).Where(e => e.IsIn(Groups.SecurityOfficers)).Select(e => e.Id).ToList();
        Assert.IsTrue(officers.Count > 0);
        CollectionAssert.AreEquivalent(officers, message.Recipients.ToList());
    }

    [TestMethod]
    public async Task Revocation_ends_the_grant_and_removes_the_group()
    {
        var grant = await _db.Grants.FirstAsync(g => g.EmployeeId == "E10033" && g.AppCode == "CRM");
        var job = Job(Bpmn.JobTypes.RevokeAccess, new { requestId = "R-OLD", grantId = grant.Id, beneficiaryId = "E10033", appCode = "CRM", role = grant.Role, revokedBecause = "leaver" });
        await new RevokeAccessHandler(_db, _ldap.Object, _api.Object, _time).HandleAsync(job, default);
        _ldap.Verify(l => l.RemoveFromGroupAsync("crm-readers", It.IsAny<Employee>(), It.IsAny<CancellationToken>()));
        await _db.Entry(grant).ReloadAsync();
        Assert.AreEqual(GrantState.Ended, grant.State);
        Assert.AreEqual("leaver", grant.EndReason);
    }

    [TestMethod]
    public async Task Onboarding_assigns_every_mandatory_course_once()
    {
        var job = Job(Bpmn.JobTypes.AssignTrainings, new { employeeId = "E10033", startDate = Now.AddDays(7) });
        var handler = new AssignTrainingsHandler(_db, _time);
        await handler.HandleAsync(job, default);
        await handler.HandleAsync(job, default);
        var mandatory = await _db.Courses.CountAsync(c => c.Mandatory);
        Assert.AreEqual(mandatory, await _db.Assignments.CountAsync(a => a.EmployeeId == "E10033"));
    }
}
