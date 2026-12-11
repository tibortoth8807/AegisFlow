using AegisFlow.Core;

namespace AegisFlow.UnitTests;

[TestClass]
public sealed class AccessRulesTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 14, 9, 0, 0, TimeSpan.Zero);
    private static Employee Person(string id, string? manager = null) => new() { Id = id, Name = $"Person {id}", Team = "T", Email = $"{id}@x", ManagerId = manager };
    private static readonly Application Crm = new() { Code = "CRM", Name = "Customer CRM", OwnerId = "E4", RequiredCourse = "DP-101", Roles = [new AppRole { Name = "Reader" }] };

    private static AccessRules.Facts Facts(bool granted = false, int open = 0, bool same = false, bool training = true, bool onboarding = false) =>
        new(Person("E1"), Crm, Crm.Roles[0], granted, open, same, training, onboarding);

    [TestMethod]
    public void A_request_for_yourself_or_a_direct_report_is_allowed()
    {
        AccessRules.EnsureMayRequestFor(Person("E1"), Person("E1"));
        AccessRules.EnsureMayRequestFor(Person("E9"), Person("E1", manager: "E9"));
        Assert.ThrowsException<ForbiddenException>(() => AccessRules.EnsureMayRequestFor(Person("E2"), Person("E1", manager: "E9")));
    }

    [TestMethod]
    public void The_justification_needs_15_characters()
    {
        var e = Assert.ThrowsException<ValidationFailedException>(() => AccessRules.ValidateJustification("too short"));
        Assert.IsTrue(e.Errors.ContainsKey("justification"));
        AccessRules.ValidateJustification("Weekly pipeline review");
    }

    [DataTestMethod]
    [DataRow(true, 0, false, true, "request.already_granted")]
    [DataRow(false, 1, true, true, "request.duplicate")]
    [DataRow(false, 5, false, true, "request.too_many_open")]
    [DataRow(false, 0, false, false, "request.training_required")]
    public void Rule_violations_carry_a_stable_code(bool granted, int open, bool same, bool training, string code)
    {
        var e = Assert.ThrowsException<RuleViolationException>(() => AccessRules.Check(Facts(granted, open, same, training)));
        Assert.AreEqual(code, e.Code);
    }

    [TestMethod]
    public void Joiners_get_their_default_access_before_the_training()
    {
        AccessRules.Check(Facts(training: false, onboarding: true));
    }

    [TestMethod]
    public void Four_eyes()
    {
        Assert.IsNotNull(AccessRules.WhyCannotDecide("E1", requesterId: "E1", beneficiaryId: "E2", []));
        Assert.IsNotNull(AccessRules.WhyCannotDecide("E2", requesterId: "E1", beneficiaryId: "E2", []));
        Assert.IsNotNull(AccessRules.WhyCannotDecide("E3", "E1", "E1", ["E3", null]), "decided the manager step already");
        Assert.IsNull(AccessRules.WhyCannotDecide("E3", "E1", "E1", ["E4", null]));
    }

    [TestMethod]
    public void A_training_completion_is_valid_for_its_months()
    {
        var course = new Course { Code = "DP-101", Title = "GDPR", ValidityMonths = 12 };
        Assert.IsTrue(AccessRules.IsTrainingValid(new TrainingCompletion { EmployeeId = "E1", Course = "DP-101", CompletedAt = Now.AddMonths(-11) }, course, Now));
        Assert.IsFalse(AccessRules.IsTrainingValid(new TrainingCompletion { EmployeeId = "E1", Course = "DP-101", CompletedAt = Now.AddMonths(-13) }, course, Now));
        Assert.IsFalse(AccessRules.IsTrainingValid(null, course, Now));
    }

    [TestMethod]
    public void Process_variables_say_whether_the_manager_asked()
    {
        var mgr = Person("E9");
        var report = Person("E1", manager: "E9");
        var role = new AppRole { Name = "Administrator", Privileged = true, ValidityDays = 90, Risk = RoleRisk.High };
        var v = AccessRequestVariables.For("R-1", mgr, report, Crm, role, "Cleanup of duplicate accounts");
        Assert.IsTrue(v.RequestedByManager);
        Assert.AreEqual("high", v.Risk);
        Assert.AreEqual("ldap-group", v.Provisioning);
        Assert.IsFalse(AccessRequestVariables.For("R-2", report, report, Crm, role, "x").RequestedByManager);
    }
}
