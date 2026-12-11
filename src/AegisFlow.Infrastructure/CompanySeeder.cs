using System.Text.Json;
using AegisFlow.Core;
using Microsoft.EntityFrameworkCore;

namespace AegisFlow.Infrastructure;

/// <summary>Loads the fictional company (seed/company.json, the same file the browser demo uses) into an empty database.</summary>
public static class CompanySeeder
{
    private sealed record Seed(List<SeedEmployee> Employees, List<SeedApp> Applications, List<SeedCourse> Courses, List<SeedCompletion> Completions,
        Dictionary<string, List<SeedDefault>> TeamDefaults, List<SeedGrant> Grants);
    private sealed record SeedEmployee(string Id, string Name, string Title, string Team, string Department, string? ManagerId, string Type, string Email,
        string Location, string Status, int? StartDaysAgo, List<string> Groups);
    private sealed record SeedApp(string Code, string Name, string Description, string OwnerId, string Provisioning, string? RequiredCourse, List<SeedRole> Roles);
    private sealed record SeedRole(string Name, string Description, bool Privileged, int ValidityDays, string Risk, string? Group);
    private sealed record SeedCourse(string Code, string Title, bool Mandatory, int ValidityMonths);
    private sealed record SeedCompletion(string EmployeeId, string Course, int CompletedDaysAgo);
    private sealed record SeedDefault(string AppCode, string Role);
    private sealed record SeedGrant(string EmployeeId, string AppCode, string Role, int GrantedDaysAgo);

    public static async Task SeedAsync(AegisFlowDbContext db, DateTimeOffset now, CancellationToken ct = default)
    {
        if (await db.Employees.AnyAsync(ct)) return;
        await using var stream = typeof(CompanySeeder).Assembly.GetManifestResourceStream("AegisFlow.company.json")
            ?? throw new InvalidOperationException("Embedded company.json is missing.");
        var seed = await JsonSerializer.DeserializeAsync<Seed>(stream, new JsonSerializerOptions(JsonSerializerDefaults.Web), ct)
            ?? throw new InvalidOperationException("company.json is empty.");
        var today = DateOnly.FromDateTime(now.UtcDateTime);

        db.Employees.AddRange(seed.Employees.Select(e => new Employee
        {
            Id = e.Id, Name = e.Name, Title = e.Title, Team = e.Team, Department = e.Department, ManagerId = e.ManagerId, Type = e.Type, Email = e.Email,
            Location = e.Location, Status = Enum.Parse<EmployeeStatus>(e.Status, ignoreCase: true), Groups = e.Groups,
            StartDate = e.StartDaysAgo is { } d ? today.AddDays(-d) : null,
        }));
        db.Applications.AddRange(seed.Applications.Select(a => new Application
        {
            Code = a.Code, Name = a.Name, Description = a.Description, OwnerId = a.OwnerId, Provisioning = Wire.ParseProvisioning(a.Provisioning), RequiredCourse = a.RequiredCourse,
            Roles = a.Roles.Select(r => new AppRole { Name = r.Name, Description = r.Description, Privileged = r.Privileged, ValidityDays = r.ValidityDays, Risk = Enum.Parse<RoleRisk>(r.Risk, true), Group = r.Group }).ToList(),
        }));
        db.Courses.AddRange(seed.Courses.Select(c => new Course { Code = c.Code, Title = c.Title, Mandatory = c.Mandatory, ValidityMonths = c.ValidityMonths }));
        db.Completions.AddRange(seed.Completions.Select(c => new TrainingCompletion { EmployeeId = c.EmployeeId, Course = c.Course, CompletedAt = now.AddDays(-c.CompletedDaysAgo) }));
        db.TeamDefaults.AddRange(seed.TeamDefaults.SelectMany(t => t.Value.Select(d => new TeamDefault { Team = t.Key, AppCode = d.AppCode, Role = d.Role })));
        var n = 0;
        db.Grants.AddRange(seed.Grants.Select(g => new Grant
        {
            Id = $"G-{++n:0000}", EmployeeId = g.EmployeeId, AppCode = g.AppCode, Role = g.Role, GrantedAt = now.AddDays(-g.GrantedDaysAgo),
            ExpiresAt = now.AddDays(365 - g.GrantedDaysAgo % 365), Via = "seed",
        }));
        db.Accounts.AddRange(seed.Employees.Where(e => e.Status == "active").Select(e => new DirectoryAccount { EmployeeId = e.Id, AccountName = e.Email.Split('@')[0], CreatedAt = now }));
        await db.SaveChangesAsync(ct);
    }
}
