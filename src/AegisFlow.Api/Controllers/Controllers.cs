using AegisFlow.Api.Hosting;
using AegisFlow.Api.Services;
using AegisFlow.Core;
using AegisFlow.Infrastructure;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace AegisFlow.Api.Controllers;

[ApiController]
[Route("api/requests")]
public sealed class RequestsController(RequestService requests) : ControllerBase
{
    /// <summary>Ask for access: checks, then starts an access-request process instance.</summary>
    [HttpPost]
    public async Task<ActionResult<RequestDto>> Submit(NewRequest input, CancellationToken ct)
    {
        var created = await requests.SubmitAsync(input, ct);
        return CreatedAtAction(nameof(Get), new { id = created.Id }, created);
    }

    [HttpGet]
    public Task<IReadOnlyList<RequestDto>> Mine([FromQuery] bool team, CancellationToken ct) => requests.MineAsync(team, ct);

    /// <summary>The request, where its process is waiting, incidents and the grant.</summary>
    [HttpGet("{id}")]
    public Task<RequestDetailDto> Get(string id, CancellationToken ct) => requests.GetAsync(id, ct);

    [HttpPost("{id}/withdraw")]
    public async Task<IActionResult> Withdraw(string id, CancellationToken ct) { await requests.WithdrawAsync(id, ct); return Accepted(); }

    [HttpPost("{id}/revoke")]
    public async Task<IActionResult> Revoke(string id, RevokeRequest input, CancellationToken ct) { await requests.RevokeAsync(id, input, ct); return Accepted(); }
}

[ApiController]
[Route("api/tasks")]
public sealed class TasksController(TaskService tasks) : ControllerBase
{
    [HttpGet]
    public Task<IReadOnlyList<TaskDto>> Mine(CancellationToken ct) => tasks.MineAsync(ct);

    [HttpGet("{key}")]
    public Task<TaskDetailDto> Get(string key, CancellationToken ct) => tasks.GetAsync(key, ct);

    [HttpPost("{key}/complete")]
    public async Task<IActionResult> Complete(string key, CompleteTask input, CancellationToken ct) { await tasks.CompleteAsync(key, input, ct); return NoContent(); }
}

[ApiController]
[Route("api/joiners")]
public sealed class JoinersController(JoinerService joiners) : ControllerBase
{
    [HttpPost]
    public async Task<ActionResult<JoinerStarted>> Register(NewJoiner input, CancellationToken ct) => Accepted(await joiners.RegisterAsync(input, ct));
}

[ApiController]
[Route("api/incidents")]
public sealed class IncidentsController(OperationsService operations) : ControllerBase
{
    [HttpGet]
    public Task<IReadOnlyList<IncidentDto>> List(CancellationToken ct) => operations.IncidentsAsync(ct);

    [HttpPost("{key}/retry")]
    public async Task<IActionResult> Retry(string key, CancellationToken ct) { await operations.RetryAsync(key, ct); return Accepted(); }
}

[ApiController]
[Route("api")]
public sealed class DirectoryController(AegisFlowDbContext db, ICurrentUser me) : ControllerBase
{
    [HttpGet("me")]
    public async Task<object> GetMe(CancellationToken ct)
    {
        var e = await db.Employees.AsNoTracking().FirstAsync(x => x.Id == me.Id, ct);
        var reports = await db.Employees.AsNoTracking().Where(x => x.ManagerId == me.Id).Select(x => new { x.Id, x.Name }).ToListAsync(ct);
        return new { e.Id, e.Name, e.Title, e.Team, e.Groups, reports };
    }

    [HttpGet("applications")]
    public async Task<object> GetApplications(CancellationToken ct) =>
        await db.Applications.AsNoTracking().OrderBy(a => a.Name).Select(a => new { a.Code, a.Name, a.Description, a.OwnerId, a.Provisioning, a.RequiredCourse, a.Roles }).ToListAsync(ct);

    [HttpGet("mails")]
    public async Task<object> GetMails(CancellationToken ct) =>
        await db.Mails.AsNoTracking().Where(m => m.To == me.Id).OrderByDescending(m => m.Id).Take(50).ToListAsync(ct);
}
