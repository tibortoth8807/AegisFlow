using System.Reflection;
using System.Xml.Linq;
using AegisFlow.Camunda;
using AegisFlow.Core;
using AegisFlow.Workers.Handlers;

namespace AegisFlow.UnitTests;

/// <summary>
/// The BPMN/DMN files and the code have to agree – job types, messages, user tasks, forms. A modeler can change a
/// diagram without touching C#; these tests catch the mismatch before Camunda raises an incident in production.
/// </summary>
[TestClass]
public sealed class ModelContractTests
{
    private static readonly XNamespace Bpmn2 = "http://www.omg.org/spec/BPMN/20100524/MODEL";
    private static readonly XNamespace Zeebe = "http://camunda.org/schema/zeebe/1.0";
    private static readonly string Dir = Path.Combine(AppContext.BaseDirectory, "processes");
    private static IEnumerable<XDocument> Models => Directory.GetFiles(Dir, "*.bpmn").Select(XDocument.Load);
    private static IEnumerable<string> Constants(Type t) => t.GetFields(BindingFlags.Public | BindingFlags.Static).Where(f => f.IsLiteral).Select(f => (string)f.GetRawConstantValue()!);

    [TestMethod]
    public void Every_job_type_in_the_models_has_exactly_one_handler()
    {
        var modelTypes = Models.SelectMany(d => d.Descendants(Zeebe + "taskDefinition")).Select(t => (string)t.Attribute("type")!).ToHashSet();
        var handlers = typeof(NotifyHandler).Assembly.GetTypes().Select(t => t.GetCustomAttribute<JobTypeAttribute>()?.Type).OfType<string>().ToList();
        CollectionAssert.AreEquivalent(modelTypes.OrderBy(x => x).ToList(), handlers.Distinct().OrderBy(x => x).ToList(), "job types in the models vs [JobType] handlers");
        Assert.AreEqual(handlers.Count, handlers.Distinct().Count(), "two handlers for one job type");
        CollectionAssert.IsSubsetOf(modelTypes.ToList(), Constants(typeof(Bpmn.JobTypes)).ToList());
    }

    [TestMethod]
    public void Process_ids_messages_and_errors_match_the_constants()
    {
        var processes = Models.SelectMany(d => d.Root!.Elements(Bpmn2 + "process")).Select(p => (string)p.Attribute("id")!).ToList();
        CollectionAssert.AreEquivalent(Constants(typeof(Bpmn.Processes)).ToList(), processes);
        var messages = Models.SelectMany(d => d.Root!.Elements(Bpmn2 + "message")).Select(m => (string)m.Attribute("name")!).Distinct().ToList();
        CollectionAssert.AreEquivalent(Constants(typeof(Bpmn.Messages)).ToList(), messages);
        var errors = Models.SelectMany(d => d.Root!.Elements(Bpmn2 + "error")).Select(m => (string)m.Attribute("errorCode")!).Distinct().ToList();
        CollectionAssert.AreEquivalent(Constants(typeof(Bpmn.Errors)).ToList(), errors);
    }

    [TestMethod]
    public void User_tasks_are_known_and_their_forms_are_deployed_with_them()
    {
        foreach (var task in Models.SelectMany(d => d.Descendants(Bpmn2 + "userTask")))
        {
            var id = (string)task.Attribute("id")!;
            Assert.IsTrue(Bpmn.UserTasks.All.Contains(id), $"user task {id} is not in Bpmn.UserTasks");
            var form = (string?)task.Descendants(Zeebe + "formDefinition").FirstOrDefault()?.Attribute("formId");
            Assert.IsNotNull(form, $"{id} has no form");
            Assert.IsTrue(File.ReadAllText(Path.Combine(Dir, $"{form}.form")).Contains($"\"id\": \"{form}\""), $"{form}.form is missing or has another id");
            Assert.IsNotNull(task.Descendants(Zeebe + "assignmentDefinition").FirstOrDefault(), $"{id} is assigned to nobody");
        }
    }

    [TestMethod]
    public void Called_processes_and_decisions_exist()
    {
        var processes = Constants(typeof(Bpmn.Processes)).ToHashSet();
        foreach (var called in Models.SelectMany(d => d.Descendants(Zeebe + "calledElement")))
            Assert.IsTrue(processes.Contains((string)called.Attribute("processId")!));
        XNamespace dmn = "https://www.omg.org/spec/DMN/20191111/MODEL/";
        var decisions = XDocument.Load(Path.Combine(Dir, "approval-routing.dmn")).Descendants(dmn + "decision").Select(d => (string)d.Attribute("id")!).ToHashSet();
        foreach (var called in Models.SelectMany(d => d.Descendants(Zeebe + "calledDecision")))
            Assert.IsTrue(decisions.Contains((string)called.Attribute("decisionId")!));
    }

    [TestMethod]
    public void Every_exclusive_gateway_with_a_choice_has_a_default_flow()
    {
        foreach (var gw in Models.SelectMany(d => d.Descendants(Bpmn2 + "exclusiveGateway")).Where(g => g.Elements(Bpmn2 + "outgoing").Count() > 1))
            Assert.IsNotNull(gw.Attribute("default"), $"{gw.Attribute("id")}: without a default flow an unexpected value becomes an incident");
    }

    [TestMethod]
    public void Approval_routing_table_has_a_catch_all_last_rule()
    {
        XNamespace dmn = "https://www.omg.org/spec/DMN/20191111/MODEL/";
        var table = XDocument.Load(Path.Combine(Dir, "approval-routing.dmn")).Descendants(dmn + "decisionTable").Single();
        Assert.AreEqual("FIRST", (string?)table.Attribute("hitPolicy"));
        var last = table.Elements(dmn + "rule").Last();
        Assert.IsTrue(last.Elements(dmn + "inputEntry").All(e => e.Element(dmn + "text")!.Value.Trim() == "-"), "the last rule must match everything");
    }
}
