using System.Net.Http.Json;
using AegisFlow.IntegrationTests;
using AegisFlow.PerformanceTests.Framework;

namespace AegisFlow.PerformanceTests;

/// <summary>
/// The API's own cost, without the engine (fake Camunda): what people do most – look at their requests and tasks –
/// and submitting. Runs in every CI build.
/// </summary>
[TestClass]
[TestCategory("Performance")]
public sealed class ApiLoadTests
{
    private static readonly string[] Users = [People.Employee, People.Manager, People.CrmOwner, People.Security, People.Admin, "E10033", "E10041", "E10012"];

    [TestMethod]
    public async Task Browsing_and_asking_stays_fast_under_25_users()
    {
        using var app = new ApiFactory();
        app.Fake.AddTask("Task_managerApproval", People.Manager, null, new { requesterId = People.Employee, beneficiaryId = People.Employee, role = "Reader", appName = "Customer CRM", beneficiaryName = "Ferenc Oláh" });
        var scenario = new Scenario("api-browse-and-ask", i => app.As(Users[i % Users.Length]),
        [
            new Step("my requests", u => u.Client.GetAsync("/api/requests"), Weight: 5),
            new Step("team requests", u => u.Client.GetAsync("/api/requests?team=true"), Weight: 2),
            new Step("my tasks", u => u.Client.GetAsync("/api/tasks"), Weight: 4),
            new Step("me", u => u.Client.GetAsync("/api/me"), Weight: 2),
            new Step("applications", u => u.Client.GetAsync("/api/applications"), Weight: 1),
            new Step("ask for access", u => u.Client.PostAsJsonAsync("/api/requests", new { appCode = "ITSM", role = "Agent", justification = "Covering the service desk during the holidays" }), Weight: 1),
        ]);
        var report = await LoadRunner.RunAsync(scenario, new LoadProfile(25, TimeSpan.FromSeconds(15), TimeSpan.FromSeconds(3)));
        var violations = report.Check(Threshold.ErrorRate(0.01), Threshold.P95All(300), Threshold.MinThroughput(50));
        report.Save(violations);
        Assert.AreEqual(0, violations.Count, string.Join("; ", violations) + "\n" + report.ToMarkdown());
    }
}
