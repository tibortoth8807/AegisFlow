using AegisFlow.Core;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.ChangeTracking;
using Microsoft.EntityFrameworkCore.Storage.ValueConversion;

namespace AegisFlow.Infrastructure;

/// <summary>
/// The directory and the read models next to the processes (code first). Process state itself lives in Camunda;
/// here are the facts the workers check and change (grants, trainings, accounts) and what the lists show.
/// </summary>
public sealed class AegisFlowDbContext(DbContextOptions<AegisFlowDbContext> options) : DbContext(options)
{
    public DbSet<Employee> Employees => Set<Employee>();
    public DbSet<Application> Applications => Set<Application>();
    public DbSet<Grant> Grants => Set<Grant>();
    public DbSet<AccessRequestRecord> Requests => Set<AccessRequestRecord>();
    public DbSet<Course> Courses => Set<Course>();
    public DbSet<TrainingCompletion> Completions => Set<TrainingCompletion>();
    public DbSet<TrainingAssignment> Assignments => Set<TrainingAssignment>();
    public DbSet<TeamDefault> TeamDefaults => Set<TeamDefault>();
    public DbSet<DirectoryAccount> Accounts => Set<DirectoryAccount>();
    public DbSet<SentMail> Mails => Set<SentMail>();

    protected override void ConfigureConventions(ModelConfigurationBuilder b)
    {
        b.Properties<Enum>().HaveConversion<string>().HaveMaxLength(32);
        b.Properties<string>().HaveMaxLength(400);
        if (Database.IsSqlite())
            b.Properties<DateTimeOffset>().HaveConversion<DateTimeOffsetToBinaryConverter>(); // SQLite cannot order DateTimeOffset otherwise
    }

    protected override void OnModelCreating(ModelBuilder m)
    {
        m.Entity<Employee>(e =>
        {
            e.HasKey(x => x.Id);
            e.Property(x => x.Groups).HasConversion(
                new ValueConverter<List<string>, string>(v => string.Join(',', v), v => v.Split(',', StringSplitOptions.RemoveEmptyEntries).ToList()),
                new ValueComparer<List<string>>((a, b) => a!.SequenceEqual(b!), v => v.Aggregate(0, (h, s) => HashCode.Combine(h, s.GetHashCode())), v => v.ToList()));
            e.HasIndex(x => x.ManagerId);
            e.HasIndex(x => x.Team);
        });
        m.Entity<Application>(e =>
        {
            e.HasKey(x => x.Code);
            e.OwnsMany(x => x.Roles, r => { r.WithOwner().HasForeignKey("AppCode"); r.HasKey("AppCode", nameof(AppRole.Name)); });
        });
        m.Entity<Grant>(e =>
        {
            e.HasKey(x => x.Id);
            e.HasIndex(x => new { x.EmployeeId, x.AppCode, x.Role, x.State });
            e.HasIndex(x => x.RequestId);
        });
        m.Entity<AccessRequestRecord>(e =>
        {
            e.HasKey(x => x.Id);
            e.Property(x => x.Justification).HasMaxLength(1000);
            e.HasIndex(x => x.BeneficiaryId);
            e.HasIndex(x => x.RequesterId);
            e.HasIndex(x => x.ProcessInstanceKey);
        });
        m.Entity<Course>().HasKey(x => x.Code);
        m.Entity<TrainingCompletion>().HasIndex(x => new { x.EmployeeId, x.Course });
        m.Entity<TrainingAssignment>().HasIndex(x => x.EmployeeId);
        m.Entity<TeamDefault>().HasIndex(x => x.Team);
        m.Entity<DirectoryAccount>().HasKey(x => x.EmployeeId);
        m.Entity<SentMail>(e => { e.Property(x => x.Body).HasMaxLength(4000); e.HasIndex(x => x.To); });
    }
}
