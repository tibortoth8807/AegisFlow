/**
 * The demo's stand-in for AegisFlow.Api: the same use cases and checks (who may ask for what, four-eyes
 * approval, who may withdraw or revoke), on top of the in-browser engine instead of Camunda.
 */
import { PROCESS_FILES } from './processes.generated';
import { Engine, newState, type EngineState, type ProcessInstance, type UserTask, type Vars } from '../engine/engine';
import { DAY, Directory, app, applications, personas, role, seedDirectory, teamDefaults, type DirectoryState, type Employee } from './directory';
import { runWorkers, type WorkStats } from './workers';

const files = (ext: string) => Object.entries(PROCESS_FILES).filter(([f]) => f.endsWith(ext)).map(([, x]) => x);
export const SOURCES = { bpmn: files('.bpmn'), dmn: files('.dmn'), forms: files('.form') };

export class DemoError extends Error {
  constructor(public code: string, message: string, public status = 422) { super(message); }
}

export type RequestStatus = { label: string; tone: 'wait' | 'ok' | 'bad' | 'off' | 'alert'; detail?: string };
export interface RequestView {
  id: string; instanceKey: string; requesterId: string; beneficiaryId: string; appCode: string; appName: string; role: string;
  justification: string; createdAt: number; status: RequestStatus; privileged: boolean; grantInstanceKey?: string; source: string;
}

const STORAGE_KEY = 'aegisflow-demo-v1';
const START = Date.parse('2026-12-14T08:30:00+01:00');
export const APPROVAL_STEPS: Record<string, string> = { Task_managerApproval: 'manager', Task_ownerApproval: 'owner', Task_securityApproval: 'security' };

export class Demo {
  engine: Engine;
  dir: Directory;
  private listeners = new Set<() => void>();
  lastWork: WorkStats = { completed: 0, failed: 0, errors: 0, durations: [] };
  workLog: { at: number; type: string; ms: number }[] = [];

  constructor(state?: { engine: EngineState; dir: DirectoryState }) {
    this.engine = new Engine(state?.engine ?? newState(START));
    this.engine.deploy(SOURCES);
    this.dir = new Directory(state?.dir ?? seedDirectory(START));
    this.engine.subscribe(() => this.emit());
    if (!state) this.seedStory();
  }

  static load(): Demo {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return new Demo(JSON.parse(raw));
    } catch { /* storage unavailable or old format: start fresh */ }
    return new Demo();
  }
  save() { try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ engine: this.engine.state, dir: this.dir.state })); } catch { /* quota or private mode */ } }
  static reset(): Demo { try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ } return new Demo(); }

  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private quiet = 0;
  emit() { if (!this.quiet) for (const l of this.listeners) l(); }
  private act<T>(fn: () => T): T {
    this.quiet++;
    try {
      const out = fn();
      this.work();
      return out;
    } finally { this.quiet--; this.save(); this.emit(); }
  }
  /** Lets every worker poll until nothing is left to do. */
  work() {
    this.quiet++;
    try {
      this.lastWork = runWorkers(this.engine, this.dir);
      for (const d of this.lastWork.durations) this.workLog.push({ at: this.engine.now, type: d.type, ms: d.ms });
      if (this.workLog.length > 3000) this.workLog.splice(0, this.workLog.length - 3000);
    } finally { this.quiet--; }
  }

  get now() { return this.engine.now; }
  /** Moves the clock in steps: at every timer and every retry back-off on the way the workers get their turn, as they would in real time. */
  advance(ms: number, save = true) {
    const run = () => {
      const target = this.now + ms;
      for (let guard = 0; guard < 5000; guard++) {
        const s = this.engine.state;
        const next = Math.min(
          ...Object.values(s.timers).map((t) => t.dueAt),
          ...Object.values(s.jobs).filter((j) => j.state === 'FAILED').map((j) => j.retryAt!),
        );
        if (!(next <= target)) break;
        this.engine.setNow(Math.max(next, this.now));
        this.work();
      }
      this.engine.setNow(target);
      this.work();
    };
    if (save) return this.act(run);
    this.quiet++;
    try { run(); } finally { this.quiet--; this.emit(); }
  }

  // ------------------------------------------------------------------ requests
  submitRequest(actorId: string, input: { beneficiaryId: string; appCode: string; role: string; justification: string }, source: DirectoryState['requests'][number]['source'] = 'portal'): RequestView {
    const rec = this.act(() => {
      const actor = this.need(actorId);
      const beneficiary = this.need(input.beneficiaryId);
      const a = app(input.appCode);
      const r = role(input.appCode, input.role);
      const errors: Record<string, string> = {};
      if (!a) errors.appCode = 'Choose an application.';
      if (!r) errors.role = 'Choose a role.';
      if (input.justification.trim().length < 15) errors.justification = 'Explain in at least 15 characters why the access is needed.';
      if (Object.keys(errors).length) throw new DemoError('validation', Object.values(errors).join(' '), 400);
      const forReport = beneficiary.managerId === actor.id;
      if (beneficiary.id !== actor.id && !forReport) throw new DemoError('forbidden', 'You can ask for access for yourself or for your direct reports.', 403);
      const id = this.dir.next('R');
      const inst = this.engine.createInstance('access-request', this.requestVariables(id, actor, beneficiary, a!.code, r!.name, input.justification.trim(), forReport));
      this.dir.state.requests.unshift({ id, instanceKey: inst.key, requesterId: actor.id, beneficiaryId: beneficiary.id, appCode: a!.code, role: r!.name, justification: input.justification.trim(), createdAt: this.now, source });
      return this.dir.state.requests[0];
    });
    return this.view(rec); // after the workers ran: the status shows where the request stopped
  }

  requestVariables(id: string, requester: Employee, beneficiary: Employee, appCode: string, roleName: string, justification: string, requestedByManager: boolean): Vars {
    const a = app(appCode)!, r = role(appCode, roleName)!;
    return {
      requestId: id, requesterId: requester.id, beneficiaryId: beneficiary.id, beneficiaryName: beneficiary.name, beneficiaryType: beneficiary.type,
      managerId: beneficiary.managerId, appCode, appName: a.name, ownerId: a.ownerId, role: r.name, roleValidityDays: r.validityDays,
      privileged: r.privileged, risk: r.risk, provisioning: a.provisioning, requiredCourse: a.requiredCourse ?? null, justification, requestedByManager,
    };
  }

  withdraw(actorId: string, requestId: string) {
    this.act(() => {
      const rec = this.record(requestId);
      if (actorId !== rec.requesterId && actorId !== rec.beneficiaryId) throw new DemoError('forbidden', 'Only the requester can withdraw a request.', 403);
      const inst = this.engine.instance(rec.instanceKey);
      if (inst.state !== 'ACTIVE' || inst.completedElements.Task_provision || inst.completedElements.Task_manualProvision) throw new DemoError('state.transition', 'The request is already decided.', 409);
      this.engine.publishMessage('access-request-withdrawn', requestId, { withdrawnBy: actorId });
    });
  }

  revoke(actorId: string, requestId: string, reason: string) {
    this.act(() => {
      const rec = this.record(requestId);
      const actor = this.need(actorId);
      const beneficiary = this.dir.employee(rec.beneficiaryId);
      const allowed = actor.groups.includes('app-admins') || app(rec.appCode)?.ownerId === actorId || beneficiary?.managerId === actorId || actorId === rec.beneficiaryId;
      if (!allowed) throw new DemoError('forbidden', 'Only the application owner, the manager, an administrator or the person can end this access.', 403);
      const n = this.engine.publishMessage('access-revocation-requested', requestId, { revokedBecause: reason, revokedBy: actorId });
      if (!n) throw new DemoError('state.transition', 'This access is not active.', 409);
    });
  }

  requests(filter: (r: RequestView) => boolean = () => true): RequestView[] {
    return this.dir.state.requests.map((r) => this.view(r)).filter(filter);
  }

  view(rec: DirectoryState['requests'][number]): RequestView {
    const inst = this.engine.state.instances[rec.instanceKey];
    const grant = Object.values(this.engine.state.instances).find((i) => i.processId === 'access-grant' && i.messageKey === rec.id);
    return {
      ...rec, appName: app(rec.appCode)?.name ?? rec.appCode, privileged: !!role(rec.appCode, rec.role)?.privileged,
      status: this.status(inst, grant), grantInstanceKey: grant?.key,
    };
  }

  private status(inst: ProcessInstance | undefined, grant: ProcessInstance | undefined): RequestStatus {
    if (!inst) return { label: 'Unknown', tone: 'off' };
    const e = this.engine;
    if (inst.state === 'ACTIVE') {
      if (e.incidentsOf(inst.key).length) return { label: 'Stuck', tone: 'alert', detail: e.incidentsOf(inst.key)[0].message };
      const task = Object.values(e.state.userTasks).find((t) => t.instanceKey === inst.key);
      if (task) return { label: task.name, tone: 'wait', detail: task.assignee ? `Waiting for ${this.dir.name(task.assignee)}` : `Waiting for ${task.candidateGroups.join(', ')}` };
      const job = Object.values(e.state.jobs).find((j) => j.instanceKey === inst.key);
      if (job?.state === 'FAILED') return { label: 'Retrying', tone: 'alert', detail: job.errorMessage };
      return { label: 'In progress', tone: 'wait' };
    }
    if (inst.state === 'TERMINATED') return { label: 'Cancelled', tone: 'off' };
    if (inst.completedElements.End_withdrawn) return { label: 'Withdrawn', tone: 'off' };
    if (inst.completedElements.End_declined) {
      const d = inst.vars.lastDecision;
      return { label: d === 'refused' ? 'Refused' : d === 'expired' ? 'Expired undecided' : 'Rejected', tone: 'bad', detail: String(inst.vars.lastComment ?? '') || undefined };
    }
    if (grant?.state === 'ACTIVE') {
      if (Object.values(e.state.userTasks).some((t) => t.instanceKey === grant.key)) return { label: 'Under review', tone: 'wait' };
      return { label: 'Active', tone: 'ok', detail: `until ${new Date(String(grant.vars.expiresAt)).toLocaleDateString('en-GB')}` };
    }
    if (grant) return { label: 'Ended', tone: 'off', detail: grant.vars.revokedBecause ? `revoked: ${String(grant.vars.revokedBecause)}` : grant.vars.reviewDecision === 'remove' ? 'removed in review' : 'expired' };
    return { label: 'Granted', tone: 'ok' };
  }

  record(requestId: string) {
    const r = this.dir.state.requests.find((x) => x.id === requestId);
    if (!r) throw new DemoError('not_found', `Request ${requestId} not found.`, 404);
    return r;
  }

  // ------------------------------------------------------------------ tasks
  tasksFor(actorId: string): UserTask[] {
    const actor = this.dir.employee(actorId);
    if (!actor) return [];
    return Object.values(this.engine.state.userTasks)
      .filter((t) => t.assignee === actorId || (!t.assignee && t.candidateGroups.some((g) => actor.groups.includes(g))))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  taskVars(t: UserTask): Vars { return this.engine.visibleVars(this.engine.state.elements[t.elementInstanceKey]); }

  /** Why this person may not complete the task, or null. Four-eyes: nobody approves their own request or two steps of one. */
  cannotComplete(actorId: string, t: UserTask): string | null {
    const actor = this.dir.employee(actorId);
    if (!actor) return 'Unknown user.';
    if (t.assignee ? t.assignee !== actorId : !t.candidateGroups.some((g) => actor.groups.includes(g))) return 'This task is not assigned to you.';
    if (APPROVAL_STEPS[t.elementId]) {
      const v = this.taskVars(t);
      if (actorId === v.requesterId || actorId === v.beneficiaryId) return 'You cannot approve a request you asked for or that is for you.';
      for (const s of Object.values(APPROVAL_STEPS)) if (v[`${s}DecidedBy`] === actorId) return 'You already decided an earlier step of this request; another person has to decide this one.';
    }
    return null;
  }

  completeTask(actorId: string, taskKey: string, values: Vars) {
    this.act(() => {
      const t = this.engine.state.userTasks[taskKey];
      if (!t) throw new DemoError('not_found', 'The task is already completed.', 404);
      const why = this.cannotComplete(actorId, t);
      if (why) throw new DemoError('forbidden', why, 403);
      if ((APPROVAL_STEPS[t.elementId] || t.elementId === 'Task_review') && !values.decision) throw new DemoError('validation', 'Choose a decision.', 400);
      if (values.decision === 'reject' && !String(values.comment ?? '').trim()) throw new DemoError('validation', 'Say why you reject the request.', 400);
      if (t.elementId === 'Task_manualProvision' && !String(values.reference ?? '').trim()) throw new DemoError('validation', 'Enter the change or ticket reference.', 400);
      this.engine.completeUserTask(taskKey, { comment: null, ...values, decidedBy: actorId });
    });
  }

  // ------------------------------------------------------------------ onboarding
  registerJoiner(actorId: string, input: { name: string; team: string; type: 'internal' | 'external'; startInDays: number }) {
    return this.act(() => {
      const actor = this.need(actorId);
      if (!actor.groups.includes('hr')) throw new DemoError('forbidden', 'Only HR can register joiners.', 403);
      if (input.name.trim().split(/\s+/).length < 2) throw new DemoError('validation', 'Enter the first and last name.', 400);
      const members = this.dir.state.employees.filter((e) => e.team === input.team);
      if (!members.length) throw new DemoError('validation', 'Choose a team.', 400);
      const counts = new Map<string, number>();
      for (const m of members) if (m.managerId) counts.set(m.managerId, (counts.get(m.managerId) ?? 0) + 1);
      const managerId = [...counts.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? personas.manager;
      const n = Math.max(...this.dir.state.employees.map((e) => Number(e.id.slice(1)))) + 1;
      const id = `E${n}`;
      const [first, ...rest] = input.name.trim().split(/\s+/);
      const email = `${first}.${rest.join('')}`.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '') + '@aegis.example';
      const emp: Employee = {
        id, name: input.name.trim(), title: 'New joiner', team: input.team, department: members[0].department, managerId, type: input.type,
        email, location: 'Budapest', status: 'preboarding', startDaysAgo: -input.startInDays, groups: [],
      };
      this.dir.state.employees.push(emp);
      const start = new Date(this.now + input.startInDays * DAY); start.setUTCHours(7, 0, 0, 0);
      const defaults = (teamDefaults[input.team] ?? []).map((d) => {
        const a = app(d.appCode)!, r = role(d.appCode, d.role)!;
        const requestId = this.dir.next('R');
        this.dir.state.requests.unshift({ id: requestId, instanceKey: '', requesterId: managerId!, beneficiaryId: id, appCode: a.code, role: r.name, justification: 'Default access of the team for a new joiner', createdAt: this.now, source: 'onboarding' });
        return { requestId, appCode: a.code, appName: a.name, ownerId: a.ownerId, role: r.name, roleValidityDays: r.validityDays, privileged: r.privileged, risk: r.risk, provisioning: a.provisioning, requiredCourse: a.requiredCourse ?? null };
      });
      const inst = this.engine.createInstance('joiner-onboarding', {
        employeeId: id, displayName: emp.name, employeeType: emp.type, managerId, startDate: start.toISOString(), defaultAccess: defaults,
      });
      // link the request records to the child instances the call activity started
      for (const child of Object.values(this.engine.state.instances).filter((i) => i.parent?.instanceKey === inst.key)) {
        const rec = this.dir.state.requests.find((r) => r.id === child.vars.requestId);
        if (rec) rec.instanceKey = child.key;
      }
      return { employee: emp, instanceKey: inst.key };
    });
  }

  // ------------------------------------------------------------------ operations
  retryIncident(actorId: string, incidentKey: string) {
    this.act(() => {
      if (!this.need(actorId).groups.includes('app-admins')) throw new DemoError('forbidden', 'Only administrators can retry incidents.', 403);
      const inc = this.engine.state.incidents[incidentKey];
      if (inc?.jobKey) this.engine.updateJobRetries(inc.jobKey, 3);
      this.engine.resolveIncident(incidentKey);
    });
  }
  setOutage(kind: 'ldap' | 'mail', down: boolean) { this.act(() => { this.dir.state.outages[kind] = down; }); }

  /** Starts n requests from random people of the company; approvers decide right away (most approve). */
  simulateLoad(n: number) {
    this.act(() => {
      const people = this.dir.state.employees.filter((e) => e.status === 'active' && e.managerId);
      const pick = <T,>(l: T[]) => l[Math.floor(Math.random() * l.length)];
      for (let i = 0; i < n; i++) {
        const who = pick(people);
        const a = pick(applications.filter((x) => x.code !== 'ERP' || Math.random() < 0.3));
        const r = pick(a.roles.filter((x) => !x.privileged || Math.random() < 0.3));
        const id = this.dir.next('R');
        const inst = this.engine.createInstance('access-request', { ...this.requestVariables(id, who, who, a.code, r.name, 'Simulated load: access for a new assignment', false), requiredCourse: null }, ['load']);
        this.dir.state.requests.unshift({ id, instanceKey: inst.key, requesterId: who.id, beneficiaryId: who.id, appCode: a.code, role: r.name, justification: 'Simulated load', createdAt: this.now, source: 'load' });
      }
      this.work();
      for (let round = 0; round < 6; round++) {
        for (const t of Object.values(this.engine.state.userTasks)) {
          const inst = this.engine.state.instances[t.instanceKey];
          if (!inst.tags.includes('load') || !APPROVAL_STEPS[t.elementId] && t.elementId !== 'Task_manualProvision') continue;
          const decider = t.assignee ?? this.dir.inGroup(t.candidateGroups[0] ?? '').find((e) => !this.cannotComplete(e.id, t))?.id;
          if (!decider) continue;
          const values = t.elementId === 'Task_manualProvision' ? { reference: `CHG-${1000 + Math.floor(Math.random() * 9000)}` } : Math.random() < 0.85 ? { decision: 'approve' } : { decision: 'reject', comment: 'Not needed for the current assignment' };
          this.engine.completeUserTask(t.key, { comment: null, ...values, decidedBy: decider });
        }
        this.work();
      }
    });
  }

  // ------------------------------------------------------------------ helpers
  need(id: string) {
    const e = this.dir.employee(id);
    if (!e) throw new DemoError('not_found', `Employee ${id} not found.`, 404);
    return e;
  }

  /** A few requests in different states, so every view has something to show on first load. */
  private seedStory() {
    const P = personas;
    let last: RequestView | undefined;
    const ask = (who: string, appCode: string, roleName: string, justification: string) => {
      try { last = this.submitRequest(who, { beneficiaryId: who, appCode, role: roleName, justification }); } catch (e) { console.warn('seed', e); }
    };
    const decide = (who: string, decision = 'approve', comment?: string) => {
      const t = Object.values(this.engine.state.userTasks).find((x) => x.instanceKey === last?.instanceKey);
      if (t) this.completeTask(who, t.key, { decision, comment: comment ?? null });
    };
    const report = this.dir.reports(P.manager).find((e) => e.id !== P.employee)!;
    // granted a while ago, now active
    ask(P.employee, 'CRM', 'Sales user', 'Taking over two key accounts from January');
    decide(P.manager); decide(P.owner);
    this.advance(3 * 3_600_000);
    // privileged: waiting for a security officer
    ask(P.employee, 'CRM', 'Administrator', 'Fixing the duplicate account cleanup job in the CRM');
    decide(P.manager); decide(P.owner);
    // waiting for the manager
    ask(P.employee, 'VPN', 'Standard', 'Working from home on Fridays from next month');
    ask(report.id, 'GIT', 'Developer', 'Maintaining the sales dashboards repository');
    // refused by the rules: no finance training
    ask(P.employee, 'ERP', 'Reporting', 'Monthly revenue reconciliation report');
    // rejected by the owner
    ask(report.id, 'CRM', 'Sales user', 'Helping out the sales team in December');
    decide(P.manager); decide(P.owner, 'reject', 'Analysts get Reader; ask for Sales user when you own accounts');
    this.advance(20 * 60_000);
  }
}
