# Aegis Flow – access processes on Camunda 8

**The access requests of [Aegis](https://github.com/tibortoth8807/Aegis), run by a process engine.** Asking for a role, the approvals, provisioning, expiry, periodic reviews and onboarding are BPMN processes on Camunda 8.10; who has to approve is a DMN decision table; the work is done by C# job workers; Prometheus and Grafana show how it all runs.

### ▶️ [Play with the processes in your browser](https://tibortoth8807.github.io/AegisFlow/) – switch persona at the top right, jump the clock ahead, switch the LDAP server off

[![Backend](https://github.com/tibortoth8807/AegisFlow/actions/workflows/backend.yml/badge.svg)](https://github.com/tibortoth8807/AegisFlow/actions/workflows/backend.yml)
[![Frontend](https://github.com/tibortoth8807/AegisFlow/actions/workflows/frontend.yml/badge.svg)](https://github.com/tibortoth8807/AegisFlow/actions/workflows/frontend.yml)

![The access-request process with live tokens and incidents](docs/screenshots/02-processes.png)

| | |
|---|---|
| **Processes** | BPMN 2.0 for Camunda 8.10 – user tasks with forms, timers (reminders, expiry, start date), messages, an event subprocess, error boundary events, an event-based gateway, a call activity with multi-instance |
| **Decisions** | DMN decision table (hit policy FIRST) chooses the approvers and the maximum validity |
| **Workers** | .NET 10 – a small job-worker runtime over the Orchestration Cluster REST API (long polling, bounded concurrency, retries with back-off, BPMN errors) |
| **API** | ASP.NET Core, EF Core code first (PostgreSQL / SQLite), the checks an engine cannot make (four-eyes), problem details for every error |
| **Monitoring** | Prometheus (Camunda, API, every worker replica), a Grafana dashboard, alert rules |
| **Runs on** | Docker Compose (everything incl. Camunda, Mailpit, Grafana) or Kubernetes (kustomize; Camunda via its Helm chart) |
| **Tests** | unit (MSTest + Moq), API integration, **end to end on a real Camunda in Testcontainers**, load tests, Playwright UI tests, plus contract tests between the models and the code |

## Why a second version of the same thing?

[Aegis](https://github.com/tibortoth8807/Aegis) runs the access-request workflow in code: one class per state (state pattern). That is the right call while the workflow is part of the application and changes with it. Aegis Flow takes the same workflow to a process engine – the other common answer in banks, insurers, telcos and the public sector – and shows what changes:

| | State pattern in code (Aegis) | Process engine (Aegis Flow) |
|---|---|---|
| Where the flow lives | C# classes | a BPMN diagram the business can read, versioned and deployed |
| Who decides who approves | code | a DMN table – policy, changeable without a release |
| Waiting days for a decision, reminders, expiry | a daily job scans the database | timers in the model |
| Something external fails | exception, someone has to notice | retries with back-off, then an **incident** in Operate, retried after the fix |
| What happened to request X | the history table | Operate: the path the instance took, every variable |
| Scaling the slow part | scale the whole app | scale the workers of one job type |
| Cost | none | a cluster to run (and a licence in production) |

Both are reasonable; the interesting part is knowing which one a situation needs.

## The processes

All files are in [`processes/`](processes) – open them in [Camunda Modeler](https://camunda.com/download/modeler/). The browser demo runs exactly these files.

### Access request

![Access request](docs/screenshots/03-instance.png)

1. **Check request rules** (worker): duplicates, already granted, at most 5 open requests, required training. A violation is a **BPMN error** (`REQUEST_RULE_VIOLATION`) caught by a boundary event – a business outcome, not a technical failure.
2. **Determine approvers** – business rule task calling the [`approval-routing`](processes/approval-routing.dmn) decision table; an output mapping caps the validity: `min([routing.validDays, roleValidityDays])`.
3. **Manager / application owner / security approval** – Camunda user tasks with a [form](processes/approval-decision.form); the security step goes to the `security-officers` group. Each has a **non-interrupting timer** (reminder every 2 days) and an **interrupting timer** (expires after 7 days).
4. **Provision access** – LDAP group or the application's API, **5 retries with back-off**, then an incident. Applications without automation go to the `app-admins` as a manual task.
5. **Hand over to access lifecycle** – a send task: the worker publishes the `access-granted` message.
6. **Request withdrawn** – an interrupting **event subprocess** with a message start event: the requester can withdraw at any point before provisioning.

### Access grant

![Access grant](docs/screenshots/08-grant-lifecycle.png)

Started by a **message start event**. An **event-based gateway** waits for whichever comes first: the expiry date (timer), a revocation (message – leaver, manager, owner), or the periodic review (timer, every 90 days → the owner confirms or removes, looping back). Then the access is revoked and the person is told.

Splitting the grant off keeps the request short-lived (it ends when the access is granted) – which is what lets onboarding wait for its requests.

### Joiner onboarding

![Joiner onboarding](docs/screenshots/09-onboarding.png)

A **parallel gateway** runs three branches: create the directory account, assign the mandatory trainings, and **request the team's default access** – a **call activity with parallel multi-instance**, one access-request instance per default role (owner approval only, because the manager is the requester). Then a **timer (timeDate)** waits for the start date, the employee is activated and the manager gets a welcome checklist.

### The decision table

![Decision table](docs/screenshots/05-decision-table.png)

## What the code adds to the engine

**Four-eyes.** Camunda assigns a task to a person or a group; it does not know that the person asking must not approve, or that nobody may decide two steps of one request. The API checks this before it completes a task ([`AccessRules.WhyCannotDecide`](src/AegisFlow.Core/AccessRules.cs)) – users decide through the API, not directly in Tasklist.

**Central exception handling – twice.** In the API one `IExceptionHandler` turns every exception, Camunda's own errors included, into problem details with a stable `code`. In the workers one place decides what an exception means for the process:

```csharp
// JobWorkerHost.HandleAsync – the handler just returns or throws
var result = await handler.HandleAsync(job, ct);
await camunda.CompleteJobAsync(job.JobKey, result, ct);                          // done
...
catch (BpmnErrorException e)   → ThrowErrorAsync(job, e.ErrorCode, e.Message, e.Variables)   // business outcome, the model handles it
catch (Exception e)            → FailJobAsync(job, retries - 1, e.Message, backOff)          // technical: retry 5 s, 10 s, 20 s … then incident
```

**Idempotent handlers.** A job can run twice (a completion lost on the network, a worker restarting). Provisioning returns the grant it created the first time; LDAP "already a member" counts as success.

**Contract tests between the models and the code.** A modeler can change a diagram without touching C#. [`ModelContractTests`](tests/AegisFlow.UnitTests/ModelContractTests.cs) parse the `.bpmn` files: every job type has exactly one `[JobType]` handler, every message and error code is a constant in the code, every user task has a form that is deployed with it, every exclusive gateway has a default flow, the decision table ends with a catch-all rule.

## Architecture

```mermaid
flowchart LR
  user[People] -- REST --> api[AegisFlow.Api<br/>requests, tasklist, joiners, incidents]
  api -- REST v2: start, search, complete,<br/>publish messages --> camunda[(Camunda 8.10<br/>Zeebe · Operate · Tasklist)]
  workers[AegisFlow.Workers<br/>× N replicas] -- long polling: activate,<br/>complete / fail / throw error --> camunda
  api --> db[(PostgreSQL<br/>directory, grants, read model)]
  workers --> db
  workers --> ldap[(LDAP)]
  workers --> smtp[Mail]
  prom[Prometheus] --> camunda & api & workers
  grafana[Grafana] --> prom
```

```text
processes/                BPMN, DMN and forms – deployed by the API on start-up
src/
  AegisFlow.Core/         the directory model, the access rules, the process contract (ids, job types, messages, variables)
  AegisFlow.Camunda/      ICamundaClient over the REST API (v2), OAuth/Basic, the job-worker runtime, worker metrics
  AegisFlow.Infrastructure/ EF Core (PostgreSQL / SQLite), company seed, LDAP (System.DirectoryServices.Protocols), mail
  AegisFlow.Workers/      the eight job handlers + host (/metrics, /health)
  AegisFlow.Api/          controllers, demo sign-in, exception handler, process deployer, Camunda statistics for Prometheus
tests/                    unit, integration (fake + real Camunda), performance
frontend/                 the browser demo: a small BPMN engine running the same files, Tasklist- and Operate-like views
ops/                      Prometheus config + alert rules, Grafana dashboard, LDAP seed
k8s/                      kustomize base + local overlay, Helm values for Camunda
```

The REST client is deliberately thin and readable; Camunda's official C# SDK (fully supported since 8.10) can replace it behind `ICamundaClient` without touching the workers.

## Run it

**In the browser:** `cd frontend && npm install && npm run dev` → http://localhost:5174

**Everything with Docker** (Camunda, PostgreSQL, Mailpit, API, two worker replicas, Prometheus, Grafana):

```bash
docker compose up --build
```

| | |
|---|---|
| API | http://localhost:5090 – walk through [`requests.http`](requests.http) (people are chosen with the `X-Aegis-User` header) |
| Operate / Tasklist | http://localhost:8088/operate · http://localhost:8088/tasklist |
| Grafana | http://localhost:3000 – dashboard *Aegis Flow* |
| Prometheus | http://localhost:9090 – alerts under *Alerts* |
| Mailpit | http://localhost:8025 – the mails of the notify worker |

With a real LDAP server: `docker compose -f docker-compose.yml -f docker-compose.ldap.yml up --build`.
On Kubernetes: see [`k8s/`](k8s/README.md).

Camunda 8 Self-Managed is free for development and testing; production use needs a Camunda licence.

## Monitoring

![Monitoring](docs/screenshots/06-monitoring.png)

| Source | What |
|---|---|
| Camunda `:9600/actuator/prometheus` | the engine itself |
| API `/metrics` | running instances per process, open user tasks, oldest open task, active incidents (from Camunda's search API); instances started, decisions, messages; HTTP |
| every worker `/metrics` | jobs handled by outcome (completed / failed / bpmn_error), handling time histogram, activations, poll errors, last successful poll |

[Alert rules](ops/prometheus/alerts.yml): an incident open for 5 minutes, a job type that keeps failing, a worker that stopped polling, a task waiting for more than 5 days, Camunda down.

## Tests

| Layer | What | How |
|---|---|---|
| **Unit** | rules and four-eyes; the worker runtime (complete / BPMN error / fail with back-off); the REST client (request shapes, problem answers); every handler against an in-memory SQLite copy of the company; model ↔ code contract | MSTest, **Moq** (`ICamundaClient`, `IDirectoryGateway`, `IMailSender`) |
| **API integration** | the API over HTTP: sign-in, validation, permissions, four-eyes, the error contract incl. Camunda conflicts and outages, onboarding | `WebApplicationFactory`, fake `ICamundaClient` |
| **End to end** | the real engine: deployed models, workers polling, people deciding through the API – approval and provisioning, rule refusal, privileged role with a security officer, LDAP outage → incident → retry, withdrawal through the event subprocess, revocation | **Testcontainers** (`camunda/camunda:8.10.0`), category `Camunda` |
| **Performance** | API under 25 virtual users (thresholds on p95, errors, throughput); 40 requests from ask to granted on the real engine with an approver bot | own load framework (from Aegis), results in the GitHub job summary |
| **UI** | the demo: an approval across three personas, rejection with a reason and its mail, LDAP outage → incident → retry, expiry with reminders by time travel, the decision table, onboarding, mobile | Playwright with page objects |
| **Engine** | the browser engine's BPMN semantics, FEEL and DMN against the same process files | `node:test` |

```bash
dotnet test tests/AegisFlow.UnitTests
dotnet test tests/AegisFlow.IntegrationTests --filter "TestCategory!=Camunda"
dotnet test tests/AegisFlow.IntegrationTests --filter "TestCategory=Camunda"      # needs Docker
dotnet test tests/AegisFlow.PerformanceTests
cd frontend && npm test && npx playwright test
```

## The browser demo

The demo needs no server: [`frontend/src/engine`](frontend/src/engine) is a small BPMN engine – Zeebe's semantics for the elements these models use, a FEEL subset, DMN decision tables – and the C# workers are ported to TypeScript. It reads the same `.bpmn`, `.dmn` and `.form` files (a test fails if the embedded copies drift). It is a way to play with the processes, not a replacement for Camunda.

| | |
|---|---|
| ![Requests](docs/screenshots/01-requests.png) Requests, with where each one stands | ![Tasks](docs/screenshots/04-tasks.png) Tasklist with the deployed Camunda form |
| ![Incident](docs/screenshots/07-incident.png) An incident after the LDAP outage, ready to retry | ![Mobile](docs/screenshots/10-mobile.png) On a phone |

## Background

My last project was the internal identity-and-access portal of a large company (employee registration, access ordering, LDAP, ~30,000 users) – the ancestor of [Aegis](https://github.com/tibortoth8807/Aegis). Its access ordering was a workflow in code, which is why it was natural to see what the same workflow looks like on Camunda. The companion repository [AccessDesk](https://github.com/tibortoth8807/AccessDesk) shows how such a legacy application is migrated step by step.

All people, companies and data are fictional.

## License

[MIT](LICENSE)
