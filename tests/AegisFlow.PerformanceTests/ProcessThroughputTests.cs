using System.Diagnostics;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using AegisFlow.Core;
using AegisFlow.IntegrationTests;
using AegisFlow.PerformanceTests.Framework;
using Microsoft.EntityFrameworkCore;

namespace AegisFlow.PerformanceTests;

/// <summary>
/// The whole thing under load on the real engine: many people ask at once, an approver bot decides whatever shows up
/// in the tasklists, the workers provision. Measured: time from "ask" to "granted" per request, and throughput.
/// Category "Camunda": needs Docker or AEGISFLOW_CAMUNDA_URL.
/// </summary>
[TestClass]
[TestCategory("Camunda")]
public sealed class ProcessThroughputTests
{
    [TestMethod]
    public async Task Forty_requests_are_granted_end_to_end_quickly()
    {
        using var app = new ApiFactory(await CamundaContainer.UrlAsync());
        var people = await app.Db(db => db.Employees.Where(e => e.Status == EmployeeStatus.Active && e.ManagerId != null)
            .Where(e => !db.Grants.Any(g => g.EmployeeId == e.Id && g.AppCode == "GIT" && g.Role == "Developer"))
            .OrderBy(e => e.Id).Take(40).ToListAsync());
        var approvers = people.Select(p => p.ManagerId!).Append("E10005").Distinct().ToList();

        var watch = Stopwatch.StartNew();
        var submitted = new Dictionary<string, TimeSpan>();
        await Parallel.ForEachAsync(people, new ParallelOptions { MaxDegreeOfParallelism = 10 }, async (p, ct) =>
        {
            var r = await app.As(p.Id).PostAsJsonAsync("/api/requests", new { appCode = "GIT", role = "Developer", justification = "Load test: contributing to the shared repository" }, ct);
            r.EnsureSuccessStatusCode();
            var id = (string)(await r.Content.ReadFromJsonAsync<JsonObject>(ct))!["id"]!;
            lock (submitted) submitted[id] = watch.Elapsed;
        });

        // the approver bot: approve whatever is waiting until every request is granted (or time is up)
        var done = new Dictionary<string, TimeSpan>();
        while (done.Count < submitted.Count && watch.Elapsed < TimeSpan.FromMinutes(3))
        {
            foreach (var who in approvers)
            {
                var tasks = await app.As(who).GetFromJsonAsync<JsonArray>("/api/tasks");
                foreach (var t in tasks!)
                    await app.As(who).PostAsJsonAsync($"/api/tasks/{t!["key"]}/complete", new { values = new { decision = "approve" } });
            }
            var granted = await app.Db(db => db.Requests.Where(r => r.Outcome == RequestOutcome.Granted).Select(r => r.Id).ToListAsync());
            foreach (var id in granted.Where(id => submitted.ContainsKey(id) && !done.ContainsKey(id))) done[id] = watch.Elapsed;
            await Task.Delay(500);
        }

        var samples = submitted.Select(s => new Sample("ask → granted", done.TryGetValue(s.Key, out var end) ? (end - s.Value).TotalMilliseconds : 0, 200, done.ContainsKey(s.Key), done.ContainsKey(s.Key) ? null : "not granted in time")).ToList();
        var report = new LoadReport("process-ask-to-granted", new LoadProfile(people.Count, watch.Elapsed, TimeSpan.Zero), watch.Elapsed, samples);
        var violations = report.Check(Threshold.ErrorRate(0), Threshold.P95("ask → granted", 45_000));
        report.Save(violations);
        Assert.AreEqual(0, violations.Count, string.Join("; ", violations) + "\n" + report.ToMarkdown());
    }
}
