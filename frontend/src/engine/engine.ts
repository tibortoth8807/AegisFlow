/**
 * A small BPMN engine for the browser demo. It executes the same .bpmn/.dmn files that are deployed to
 * Camunda 8, with Zeebe's semantics for the elements Aegis Flow uses: tokens, service tasks as jobs for
 * external workers (activate / complete / fail with retries / throw BPMN error), Camunda user tasks,
 * business rule tasks (DMN), exclusive / parallel / event-based gateways, timer and message catch events,
 * interrupting and non-interrupting boundary events, interrupting event subprocesses, call activities,
 * multi-instance, input/output mappings and incidents. State is plain JSON, so the demo can save it.
 *
 * It is not Zeebe: one partition, no exporters, no persistence guarantees. It exists so the processes can be
 * played with in a browser; the real thing runs on Camunda 8 (see docker-compose.yml).
 */
import { attribute, evaluate, isDateTime, isDuration, toPlain, FeelError, type FeelValue } from './feel';
import { evaluateDecision } from './dmn';
import { parseBpmn, parseDmn, parseForm, type BpmnElement, type DecisionTable, type FormModel, type ProcessModel } from './model';
import { parseCycle, parseDateTime, parseDuration } from './time';

export type Vars = Record<string, unknown>;

export interface ProcessInstance {
  key: string;
  processId: string;
  state: 'ACTIVE' | 'COMPLETED' | 'TERMINATED';
  vars: Vars;
  parent?: { instanceKey: string; elementInstanceKey: string };
  startedAt: number;
  endedAt?: number;
  takenFlows: Record<string, number>;
  completedElements: Record<string, number>;
  tags: string[];
  messageKey?: string; // correlation key of the message that started it
}
export interface ElementInstance {
  key: string;
  instanceKey: string;
  elementId: string;
  scopeKey?: string; // multi-instance body or event subprocess
  locals: Vars;
  startedAt: number;
  mi?: { total: number; done: number; next: number; outputs: unknown[]; items: unknown[] };
  miIndex?: number;
  childInstanceKey?: string;
  blocked?: { phase: 'activate' | 'complete'; vars?: Vars };
}
export interface Job {
  key: string; type: string; instanceKey: string; elementInstanceKey: string; elementId: string; processId: string;
  retries: number; state: 'ACTIVATABLE' | 'ACTIVATED' | 'FAILED' | 'INCIDENT';
  headers: Record<string, string>; worker?: string; deadline?: number; retryAt?: number; errorMessage?: string; createdAt: number;
}
export interface UserTask {
  key: string; instanceKey: string; elementInstanceKey: string; elementId: string; processId: string; name: string;
  assignee?: string; candidateGroups: string[]; formId?: string; dueDate?: string; createdAt: number;
}
export interface Timer { key: string; instanceKey: string; ownerKey: string; elementId: string; dueAt: number; repetitions: number; interval: number }
export interface Subscription { key: string; instanceKey: string; ownerKey?: string; elementId: string; messageName: string; correlationKey: string }
export interface Incident {
  key: string; instanceKey: string; elementInstanceKey: string; elementId: string; processId: string;
  type: 'JOB_NO_RETRIES' | 'UNHANDLED_ERROR_EVENT' | 'EXTRACT_VALUE_ERROR' | 'CONDITION_ERROR' | 'CALLED_ELEMENT_ERROR' | 'DECISION_EVALUATION_ERROR';
  message: string; jobKey?: string; state: 'ACTIVE' | 'RESOLVED'; createdAt: number;
}
export interface LogEntry { at: number; instanceKey: string; elementId: string; event: string; detail?: string }
export type Counter = Record<string, number>;
export interface Metrics {
  instancesStarted: Counter; instancesCompleted: Counter; instancesTerminated: Counter;
  jobsCreated: Counter; jobsCompleted: Counter; jobsFailed: Counter; jobsErrored: Counter;
  incidentsCreated: Counter; incidentsResolved: Counter; userTasksCreated: Counter; userTasksCompleted: Counter;
  decisions: Counter; messagesCorrelated: Counter; timersFired: Counter;
}
export interface EngineState {
  seq: number;
  now: number;
  instances: Record<string, ProcessInstance>;
  elements: Record<string, ElementInstance>;
  jobs: Record<string, Job>;
  userTasks: Record<string, UserTask>;
  timers: Record<string, Timer>;
  subscriptions: Record<string, Subscription>;
  incidents: Record<string, Incident>;
  joins: Record<string, string[]>;
  log: LogEntry[];
  metrics: Metrics;
}

export class EngineError extends Error {
  constructor(public code: 'NOT_FOUND' | 'INVALID_STATE' | 'INVALID_ARGUMENT', message: string) { super(message); }
}

const LOG_LIMIT = 4000;
const emptyMetrics = (): Metrics => ({
  instancesStarted: {}, instancesCompleted: {}, instancesTerminated: {}, jobsCreated: {}, jobsCompleted: {}, jobsFailed: {}, jobsErrored: {},
  incidentsCreated: {}, incidentsResolved: {}, userTasksCreated: {}, userTasksCompleted: {}, decisions: {}, messagesCorrelated: {}, timersFired: {},
});
export const newState = (now: number): EngineState => ({
  seq: 2251799813685248, now, instances: {}, elements: {}, jobs: {}, userTasks: {}, timers: {}, subscriptions: {}, incidents: {}, joins: {}, log: [], metrics: emptyMetrics(),
});

export class Engine {
  readonly processes: Record<string, ProcessModel> = {};
  readonly decisions: Record<string, DecisionTable> = {};
  readonly forms: Record<string, FormModel> = {};
  private listeners = new Set<() => void>();
  private depth = 0;

  constructor(public state: EngineState) {}

  // ------------------------------------------------------------------ deployment & observation
  deploy(resources: { bpmn?: string[]; dmn?: string[]; forms?: string[] }): void {
    for (const x of resources.bpmn ?? []) for (const p of parseBpmn(x)) this.processes[p.id] = p;
    for (const x of resources.dmn ?? []) for (const d of parseDmn(x)) this.decisions[d.id] = d;
    for (const x of resources.forms ?? []) { const f = parseForm(x); this.forms[f.id] = f; }
  }
  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private changed() { if (this.depth === 0) for (const l of this.listeners) l(); }
  private batch<T>(fn: () => T): T {
    this.depth++;
    try { return fn(); } finally { this.depth--; this.changed(); }
  }

  get now() { return this.state.now; }
  private nextKey() { return String(++this.state.seq); }
  private count(c: keyof Metrics, k: string) { const m = this.state.metrics[c]; m[k] = (m[k] ?? 0) + 1; }
  private log(instanceKey: string, elementId: string, event: string, detail?: string) {
    this.state.log.push({ at: this.now, instanceKey, elementId, event, detail });
    if (this.state.log.length > LOG_LIMIT) this.state.log.splice(0, this.state.log.length - LOG_LIMIT);
  }
  model(processId: string): ProcessModel {
    const m = this.processes[processId];
    if (!m) throw new EngineError('NOT_FOUND', `Process '${processId}' is not deployed`);
    return m;
  }
  private el(inst: ProcessInstance, id: string): BpmnElement { return this.model(inst.processId).elements[id]; }

  // ------------------------------------------------------------------ public API (mirrors the Orchestration Cluster REST API)
  createInstance(processId: string, variables: Vars = {}, tags: string[] = []): ProcessInstance {
    return this.batch(() => this.startInstance(processId, variables, undefined, tags));
  }

  cancelInstance(instanceKey: string): void {
    this.batch(() => {
      const inst = this.instance(instanceKey);
      if (inst.state !== 'ACTIVE') throw new EngineError('INVALID_STATE', 'The process instance is not active');
      this.terminateInstance(inst);
    });
  }

  activateJobs(type: string, worker: string, max: number, timeoutMs: number): (Job & { variables: Vars })[] {
    return this.batch(() => {
      const out: (Job & { variables: Vars })[] = [];
      for (const j of Object.values(this.state.jobs)) {
        if (out.length >= max) break;
        if (j.type !== type || j.state !== 'ACTIVATABLE') continue;
        j.state = 'ACTIVATED'; j.worker = worker; j.deadline = this.now + timeoutMs;
        out.push({ ...j, variables: this.visibleVars(this.state.elements[j.elementInstanceKey]) });
      }
      return out;
    });
  }

  completeJob(jobKey: string, variables: Vars = {}): void {
    this.batch(() => {
      const job = this.activatedJob(jobKey);
      delete this.state.jobs[jobKey];
      this.count('jobsCompleted', job.type);
      this.completeElement(this.state.elements[job.elementInstanceKey], variables);
    });
  }

  failJob(jobKey: string, retries: number, errorMessage: string, retryBackOffMs = 0): void {
    this.batch(() => {
      const job = this.activatedJob(jobKey);
      job.retries = retries; job.errorMessage = errorMessage; job.worker = undefined; job.deadline = undefined;
      this.count('jobsFailed', job.type);
      if (retries > 0) {
        job.state = retryBackOffMs > 0 ? 'FAILED' : 'ACTIVATABLE';
        job.retryAt = retryBackOffMs > 0 ? this.now + retryBackOffMs : undefined;
      } else {
        job.state = 'INCIDENT';
        this.raise(this.state.elements[job.elementInstanceKey], 'JOB_NO_RETRIES', errorMessage || 'No more retries left.', job.key);
      }
    });
  }

  throwError(jobKey: string, errorCode: string, errorMessage = '', variables: Vars = {}): void {
    this.batch(() => {
      const job = this.activatedJob(jobKey);
      this.count('jobsErrored', job.type);
      const ei = this.state.elements[job.elementInstanceKey];
      const inst = this.instance(ei.instanceKey);
      const model = this.model(inst.processId);
      const boundary = (model.boundaries[ei.elementId] ?? []).map((id) => model.elements[id])
        .find((b) => b.isError && (b.errorCode === null || b.errorCode === errorCode));
      if (!boundary) {
        job.state = 'INCIDENT'; job.errorMessage = errorMessage;
        this.raise(ei, 'UNHANDLED_ERROR_EVENT', `Expected to throw an error event with the code '${errorCode}' with message '${errorMessage}', but it was not caught.`, job.key);
        return;
      }
      delete this.state.jobs[jobKey];
      this.terminateElement(ei);
      this.log(inst.key, boundary.id, 'error caught', errorCode);
      this.runBoundary(inst, boundary, ei.scopeKey, { ...variables, errorCode, errorMessage });
    });
  }

  updateJobRetries(jobKey: string, retries: number): void {
    const job = this.state.jobs[jobKey];
    if (!job) throw new EngineError('NOT_FOUND', `Job ${jobKey} not found`);
    job.retries = retries;
    this.changed();
  }

  completeUserTask(taskKey: string, variables: Vars = {}): void {
    this.batch(() => {
      const task = this.state.userTasks[taskKey];
      if (!task) throw new EngineError('NOT_FOUND', `User task ${taskKey} not found`);
      delete this.state.userTasks[taskKey];
      this.count('userTasksCompleted', task.elementId);
      this.completeElement(this.state.elements[task.elementInstanceKey], variables);
    });
  }

  assignUserTask(taskKey: string, assignee: string | undefined): void {
    const task = this.state.userTasks[taskKey];
    if (!task) throw new EngineError('NOT_FOUND', `User task ${taskKey} not found`);
    task.assignee = assignee;
    this.changed();
  }

  publishMessage(name: string, correlationKey: string, variables: Vars = {}): number {
    return this.batch(() => {
      const done = new Set<string>();
      let n = 0;
      for (const sub of Object.values(this.state.subscriptions)) {
        if (sub.messageName !== name || sub.correlationKey !== correlationKey || done.has(sub.instanceKey)) continue;
        if (!this.state.subscriptions[sub.key]) continue; // removed by an earlier correlation
        done.add(sub.instanceKey); n++;
        this.count('messagesCorrelated', name);
        this.trigger(sub.instanceKey, sub.ownerKey, sub.elementId, variables);
      }
      for (const model of Object.values(this.processes)) {
        if (model.startMessage !== name) continue;
        const running = Object.values(this.state.instances).some((i) => i.processId === model.id && i.state === 'ACTIVE' && i.messageKey === correlationKey);
        if (running) continue;
        this.count('messagesCorrelated', name); n++;
        const inst = this.startInstance(model.id, variables, undefined, [], correlationKey);
        this.log(inst.key, model.startEvent, 'message correlated');
      }
      return n;
    });
  }

  resolveIncident(incidentKey: string): void {
    this.batch(() => {
      const inc = this.state.incidents[incidentKey];
      if (!inc || inc.state !== 'ACTIVE') throw new EngineError('NOT_FOUND', `Incident ${incidentKey} not found`);
      inc.state = 'RESOLVED';
      this.count('incidentsResolved', inc.type);
      this.log(inc.instanceKey, inc.elementId, 'incident resolved');
      if (inc.jobKey) {
        const job = this.state.jobs[inc.jobKey];
        if (job) {
          if (job.retries <= 0) job.retries = 1;
          job.state = 'ACTIVATABLE'; job.retryAt = undefined;
        }
        return;
      }
      const ei = this.state.elements[inc.elementInstanceKey];
      if (!ei?.blocked) return;
      const { phase, vars } = ei.blocked;
      ei.blocked = undefined;
      if (phase === 'activate') this.behave(ei); else this.completeElement(ei, vars ?? {});
    });
  }

  setVariables(instanceKey: string, vars: Vars): void {
    Object.assign(this.instance(instanceKey).vars, vars);
    this.changed();
  }

  /** Moves the clock: fires due timers in order, times out activated jobs, releases retry back-offs. */
  advance(ms: number): void { this.setNow(this.now + ms); }
  setNow(t: number): void {
    this.batch(() => {
      for (let guard = 0; guard < 10_000; guard++) {
        const due = Object.values(this.state.timers).filter((x) => x.dueAt <= t).sort((a, b) => a.dueAt - b.dueAt)[0];
        if (!due) break;
        this.state.now = Math.max(this.now, due.dueAt);
        this.releaseJobs();
        this.fireTimer(due);
      }
      this.state.now = Math.max(this.now, t);
      this.releaseJobs();
    });
  }
  private releaseJobs() {
    for (const j of Object.values(this.state.jobs)) {
      if (j.state === 'ACTIVATED' && j.deadline! <= this.now) { j.state = 'ACTIVATABLE'; j.worker = undefined; }
      if (j.state === 'FAILED' && j.retryAt! <= this.now) { j.state = 'ACTIVATABLE'; j.retryAt = undefined; }
    }
  }

  // ------------------------------------------------------------------ queries
  instance(key: string): ProcessInstance {
    const i = this.state.instances[key];
    if (!i) throw new EngineError('NOT_FOUND', `Process instance ${key} not found`);
    return i;
  }
  activeElements(instanceKey: string): ElementInstance[] {
    return Object.values(this.state.elements).filter((e) => e.instanceKey === instanceKey);
  }
  visibleVars(ei: ElementInstance | undefined): Vars {
    if (!ei) return {};
    const chain: Vars[] = [];
    for (let e: ElementInstance | undefined = ei; e; e = e.scopeKey ? this.state.elements[e.scopeKey] : undefined) chain.push(e.locals);
    return Object.assign({}, this.state.instances[ei.instanceKey]?.vars, ...chain.reverse());
  }
  incidentsOf(instanceKey: string) { return Object.values(this.state.incidents).filter((i) => i.instanceKey === instanceKey && i.state === 'ACTIVE'); }

  // ------------------------------------------------------------------ execution
  private startInstance(processId: string, variables: Vars, parent?: ProcessInstance['parent'], tags: string[] = [], messageKey?: string): ProcessInstance {
    const model = this.model(processId);
    const inst: ProcessInstance = {
      key: this.nextKey(), processId, state: 'ACTIVE', vars: structuredClone(variables), parent, startedAt: this.now,
      takenFlows: {}, completedElements: {}, tags, messageKey,
    };
    this.state.instances[inst.key] = inst;
    this.count('instancesStarted', processId);
    this.log(inst.key, processId, 'process started');
    for (const subId of model.eventSubProcesses) {
      const start = Object.values(model.elements).find((e) => e.parent === subId && e.kind === 'startEvent');
      if (start?.message) this.openSubscription(inst, undefined, start, inst.vars);
      if (start?.timer) this.scheduleTimer(inst, inst.key, start, inst.vars);
    }
    this.activate(inst, model.elements[model.startEvent], undefined);
    return inst;
  }

  private activate(inst: ProcessInstance, el: BpmnElement, scopeKey: string | undefined, locals: Vars = {}): void {
    if (inst.state !== 'ACTIVE') return;
    if (el.multiInstance) return this.activateMultiInstance(inst, el, scopeKey);
    const ei: ElementInstance = { key: this.nextKey(), instanceKey: inst.key, elementId: el.id, scopeKey, locals: { ...locals }, startedAt: this.now };
    this.state.elements[ei.key] = ei;
    this.log(inst.key, el.id, 'activated');
    try {
      for (const m of el.inputs) ei.locals[m.target] = toPlain(evaluate(m.source, this.scope(ei, true), this.now));
    } catch (e) {
      return this.block(ei, 'activate', 'EXTRACT_VALUE_ERROR', e);
    }
    this.behave(ei);
  }

  /** What an element does once it is active. */
  private behave(ei: ElementInstance): void {
    const inst = this.instance(ei.instanceKey);
    const el = this.el(inst, ei.elementId);
    try {
      switch (el.kind) {
        case 'startEvent':
        case 'endEvent':
        case 'exclusiveGateway':
        case 'parallelGateway':
          return this.completeElement(ei, {});
        case 'serviceTask':
        case 'sendTask': {
          const job: Job = {
            key: this.nextKey(), type: el.jobType!, instanceKey: inst.key, elementInstanceKey: ei.key, elementId: el.id, processId: inst.processId,
            retries: Number(attribute(el.retries, this.scope(ei), this.now) ?? 3), state: 'ACTIVATABLE', headers: el.headers ?? {}, createdAt: this.now,
          };
          this.state.jobs[job.key] = job;
          this.count('jobsCreated', job.type);
          this.attachBoundaries(inst, ei, el);
          return;
        }
        case 'userTask': {
          const s = this.scope(ei);
          const groups = attribute(el.candidateGroups, s, this.now);
          const due = attribute(el.dueDate, s, this.now);
          const task: UserTask = {
            key: this.nextKey(), instanceKey: inst.key, elementInstanceKey: ei.key, elementId: el.id, processId: inst.processId, name: el.name,
            assignee: (attribute(el.assignee, s, this.now) as string | null) ?? undefined,
            candidateGroups: Array.isArray(groups) ? (groups as string[]) : typeof groups === 'string' ? groups.split(',').map((g) => g.trim()) : [],
            formId: el.formId, dueDate: isDateTime(due) ? new Date(due.ms).toISOString() : (due as string | null) ?? undefined, createdAt: this.now,
          };
          this.state.userTasks[task.key] = task;
          this.count('userTasksCreated', el.id);
          this.attachBoundaries(inst, ei, el);
          return;
        }
        case 'businessRuleTask': {
          const table = this.decisions[el.decisionId!];
          if (!table) return this.block(ei, 'activate', 'CALLED_ELEMENT_ERROR', new Error(`Expected to evaluate decision '${el.decisionId}', but no decision found for id '${el.decisionId}'`));
          let result;
          try { result = evaluateDecision(table, this.scope(ei)); } catch (e) { return this.block(ei, 'activate', 'DECISION_EVALUATION_ERROR', e); }
          this.count('decisions', table.id);
          this.log(inst.key, el.id, 'decision evaluated', `${table.id}: ${result.matchedRules.join(', ') || 'no rule matched'}`);
          return this.completeElement(ei, { [el.resultVariable!]: toPlain(result.value) });
        }
        case 'callActivity': {
          if (!this.processes[el.calledProcessId!]) return this.block(ei, 'activate', 'CALLED_ELEMENT_ERROR', new Error(`Expected process with BPMN process id '${el.calledProcessId}' to be deployed, but not found.`));
          this.attachBoundaries(inst, ei, el);
          const child = this.startInstance(el.calledProcessId!, { ...ei.locals }, { instanceKey: inst.key, elementInstanceKey: ei.key });
          ei.childInstanceKey = child.key;
          return;
        }
        case 'intermediateCatchEvent':
          if (el.timer) this.scheduleTimer(inst, ei.key, el, this.scope(ei));
          if (el.message) this.openSubscription(inst, ei.key, el, this.scope(ei));
          return;
        case 'eventBasedGateway':
          for (const fid of el.outgoing) {
            const target = this.model(inst.processId).elements[this.model(inst.processId).flows[fid].target];
            if (target.timer) this.scheduleTimer(inst, ei.key, target, this.scope(ei));
            if (target.message) this.openSubscription(inst, ei.key, target, this.scope(ei));
          }
          return;
        case 'subProcess': {
          const model = this.model(inst.processId);
          const start = Object.values(model.elements).find((e) => e.parent === el.id && e.kind === 'startEvent')!;
          return this.activate(inst, start, ei.key, ei.locals);
        }
        case 'boundaryEvent':
          return this.completeElement(ei, {});
      }
    } catch (e) {
      if (e instanceof FeelError || e instanceof Error) return this.block(ei, 'activate', 'EXTRACT_VALUE_ERROR', e);
      throw e;
    }
  }

  private completeElement(ei: ElementInstance, variables: Vars): void {
    const inst = this.instance(ei.instanceKey);
    const el = this.el(inst, ei.elementId);
    // variables: with output mappings they are local and only the mapped values leave the element
    let outgoing: Vars;
    try {
      if (el.outputs.length) {
        const local = { ...ei.locals, ...variables };
        const s = (n: string) => (n in local ? local[n] : this.scope(ei)(n));
        outgoing = Object.fromEntries(el.outputs.map((m) => [m.target, toPlain(evaluate(m.source, s, this.now))]));
      } else outgoing = el.kind === 'callActivity' ? {} : variables;
    } catch (e) {
      return this.block(ei, 'complete', 'EXTRACT_VALUE_ERROR', e, variables);
    }
    // where do the variables go? multi-instance inner instances keep them in the body's scope
    const target = ei.miIndex !== undefined ? this.state.elements[ei.scopeKey!] : undefined;
    for (const [k, v] of Object.entries(outgoing)) this.setVariable(inst, target ?? (ei.scopeKey ? this.state.elements[ei.scopeKey] : undefined), k, v, !!target);

    if (el.kind === 'exclusiveGateway' && el.outgoing.length > 0) {
      const flows = this.model(inst.processId).flows;
      const conditional = el.outgoing.filter((f) => f !== el.default);
      let chosen: string | undefined;
      try {
        chosen = conditional.find((f) => !flows[f].condition || evaluate(flows[f].condition!, this.scope(ei), this.now) === true) ?? el.default;
      } catch (e) {
        return this.block(ei, 'complete', 'CONDITION_ERROR', e, variables);
      }
      if (!chosen) return this.block(ei, 'complete', 'CONDITION_ERROR', new Error(`Expected at least one condition to evaluate to true, or to have a default flow`), variables);
      this.finish(inst, ei, el);
      return this.take(inst, [chosen], ei.scopeKey);
    }
    this.finish(inst, ei, el);
    if (ei.miIndex !== undefined) return this.innerCompleted(inst, ei, el);
    if (el.kind === 'endEvent' || el.outgoing.length === 0) return this.scopeMaybeDone(inst, ei.scopeKey);
    this.take(inst, el.outgoing, ei.scopeKey);
  }

  private finish(inst: ProcessInstance, ei: ElementInstance, el: BpmnElement) {
    this.cleanupOwned(ei.key);
    delete this.state.elements[ei.key];
    inst.completedElements[el.id] = (inst.completedElements[el.id] ?? 0) + 1;
    this.log(inst.key, el.id, 'completed');
  }

  private setVariable(inst: ProcessInstance, scope: ElementInstance | undefined, name: string, value: unknown, local: boolean) {
    if (local && scope) { scope.locals[name] = value; return; }
    for (let s = scope; s; s = s.scopeKey ? this.state.elements[s.scopeKey] : undefined) {
      if (name in s.locals) { s.locals[name] = value; return; }
    }
    inst.vars[name] = value;
  }

  private take(inst: ProcessInstance, flowIds: string[], scopeKey: string | undefined) {
    const model = this.model(inst.processId);
    for (const fid of flowIds) {
      if (inst.state !== 'ACTIVE') return;
      inst.takenFlows[fid] = (inst.takenFlows[fid] ?? 0) + 1;
      const target = model.elements[model.flows[fid].target];
      if (target.kind === 'parallelGateway' && target.incoming.length > 1) {
        const jk = `${inst.key}:${scopeKey ?? ''}:${target.id}`;
        const arrived = (this.state.joins[jk] ??= []);
        arrived.push(fid);
        if (!target.incoming.every((f) => arrived.includes(f))) continue;
        for (const f of target.incoming) arrived.splice(arrived.indexOf(f), 1);
        if (!arrived.length) delete this.state.joins[jk];
      }
      this.activate(inst, target, scopeKey);
    }
  }

  /** A scope (process, event subprocess, multi-instance body) is done when nothing is active in it any more. */
  private scopeMaybeDone(inst: ProcessInstance, scopeKey: string | undefined) {
    if (inst.state !== 'ACTIVE') return;
    const active = Object.values(this.state.elements).some((e) => e.instanceKey === inst.key && e.scopeKey === scopeKey);
    if (active) return;
    if (Object.keys(this.state.joins).some((k) => k.startsWith(`${inst.key}:${scopeKey ?? ''}:`))) return;
    if (scopeKey) {
      const scope = this.state.elements[scopeKey];
      if (scope) return this.completeElement(scope, {});
      return;
    }
    this.endInstance(inst, 'COMPLETED');
  }

  private endInstance(inst: ProcessInstance, state: 'COMPLETED' | 'TERMINATED') {
    inst.state = state; inst.endedAt = this.now;
    for (const s of Object.values(this.state.subscriptions)) if (s.instanceKey === inst.key) delete this.state.subscriptions[s.key];
    for (const t of Object.values(this.state.timers)) if (t.instanceKey === inst.key) delete this.state.timers[t.key];
    for (const k of Object.keys(this.state.joins)) if (k.startsWith(`${inst.key}:`)) delete this.state.joins[k];
    this.count(state === 'COMPLETED' ? 'instancesCompleted' : 'instancesTerminated', inst.processId);
    this.log(inst.key, inst.processId, state === 'COMPLETED' ? 'process completed' : 'process terminated');
    if (state === 'COMPLETED' && inst.parent) {
      const callEi = this.state.elements[inst.parent.elementInstanceKey];
      const parent = this.state.instances[inst.parent.instanceKey];
      if (callEi && parent?.state === 'ACTIVE') {
        callEi.childInstanceKey = undefined;
        Object.assign(callEi.locals, inst.vars);
        this.completeElement(callEi, { ...inst.vars });
      }
    }
  }

  private terminateInstance(inst: ProcessInstance) {
    for (const ei of this.activeElements(inst.key).filter((e) => !e.scopeKey)) this.terminateElement(ei);
    for (const ei of this.activeElements(inst.key)) this.terminateElement(ei);
    this.endInstance(inst, 'TERMINATED');
  }

  private terminateElement(ei: ElementInstance) {
    if (!this.state.elements[ei.key]) return;
    for (const inner of Object.values(this.state.elements)) if (inner.scopeKey === ei.key) this.terminateElement(inner);
    this.cleanupOwned(ei.key);
    for (const j of Object.values(this.state.jobs)) if (j.elementInstanceKey === ei.key) delete this.state.jobs[j.key];
    for (const t of Object.values(this.state.userTasks)) if (t.elementInstanceKey === ei.key) delete this.state.userTasks[t.key];
    for (const i of Object.values(this.state.incidents)) if (i.elementInstanceKey === ei.key && i.state === 'ACTIVE') { i.state = 'RESOLVED'; }
    if (ei.childInstanceKey) {
      const child = this.state.instances[ei.childInstanceKey];
      if (child?.state === 'ACTIVE') this.terminateInstance(child);
    }
    delete this.state.elements[ei.key];
    this.log(ei.instanceKey, ei.elementId, 'terminated');
  }

  private cleanupOwned(ownerKey: string) {
    for (const t of Object.values(this.state.timers)) if (t.ownerKey === ownerKey) delete this.state.timers[t.key];
    for (const s of Object.values(this.state.subscriptions)) if (s.ownerKey === ownerKey) delete this.state.subscriptions[s.key];
  }

  // ------------------------------------------------------------------ events
  private attachBoundaries(inst: ProcessInstance, ei: ElementInstance, el: BpmnElement) {
    const model = this.model(inst.processId);
    for (const id of model.boundaries[el.id] ?? []) {
      const b = model.elements[id];
      if (b.timer) this.scheduleTimer(inst, ei.key, b, this.scope(ei));
      if (b.message) this.openSubscription(inst, ei.key, b, this.scope(ei));
    }
  }

  private scheduleTimer(inst: ProcessInstance, ownerKey: string, el: BpmnElement, scope: Vars | ((n: string) => unknown)) {
    const { type, value } = el.timer!;
    const v = attribute(value, scope, this.now);
    let dueAt: number, repetitions = 1, interval = 0;
    if (type === 'timeDate') dueAt = isDateTime(v) ? v.ms : parseDateTime(String(v));
    else if (type === 'timeDuration') dueAt = this.now + (isDuration(v) ? v.ms : parseDuration(String(v)));
    else { const c = parseCycle(String(v)); repetitions = c.repetitions; interval = c.interval; dueAt = this.now + interval; }
    const t: Timer = { key: this.nextKey(), instanceKey: inst.key, ownerKey, elementId: el.id, dueAt, repetitions, interval };
    this.state.timers[t.key] = t;
  }

  private openSubscription(inst: ProcessInstance, ownerKey: string | undefined, el: BpmnElement, scope: Vars | ((n: string) => unknown)) {
    const key = attribute(el.message!.correlationKey, scope, this.now);
    const s: Subscription = { key: this.nextKey(), instanceKey: inst.key, ownerKey, elementId: el.id, messageName: el.message!.name, correlationKey: String(key ?? '') };
    this.state.subscriptions[s.key] = s;
  }

  private fireTimer(t: Timer) {
    this.count('timersFired', t.elementId);
    if (t.repetitions === 1) delete this.state.timers[t.key];
    else { t.repetitions = t.repetitions > 0 ? t.repetitions - 1 : -1; t.dueAt = this.now + t.interval; }
    this.trigger(t.instanceKey, t.ownerKey === t.instanceKey ? undefined : t.ownerKey, t.elementId, {});
  }

  /** A timer fired or a message was correlated for an event element. */
  private trigger(instanceKey: string, ownerKey: string | undefined, elementId: string, variables: Vars) {
    const inst = this.state.instances[instanceKey];
    if (!inst || inst.state !== 'ACTIVE') return;
    const el = this.el(inst, elementId);
    const owner = ownerKey ? this.state.elements[ownerKey] : undefined;
    this.log(inst.key, elementId, el.timer ? 'timer fired' : 'message correlated');
    if (el.kind === 'boundaryEvent') {
      if (!owner) return;
      if (el.interrupting) this.terminateElement(owner);
      return this.runBoundary(inst, el, owner.scopeKey, variables);
    }
    if (el.kind === 'startEvent' && el.parent) {
      // event subprocess
      const sub = this.el(inst, el.parent);
      if (el.interrupting) {
        for (const ei of this.activeElements(inst.key).filter((e) => !e.scopeKey)) this.terminateElement(ei);
        for (const s of Object.values(this.state.subscriptions)) if (s.instanceKey === inst.key) delete this.state.subscriptions[s.key];
        for (const x of Object.values(this.state.timers)) if (x.instanceKey === inst.key) delete this.state.timers[x.key];
      }
      const subEi: ElementInstance = { key: this.nextKey(), instanceKey: inst.key, elementId: sub.id, locals: {}, startedAt: this.now };
      this.state.elements[subEi.key] = subEi;
      this.log(inst.key, sub.id, 'activated');
      for (const [k, v] of Object.entries(variables)) inst.vars[k] = v;
      return this.activate(inst, el, subEi.key);
    }
    if (!owner) return;
    const ownerEl = this.el(inst, owner.elementId);
    if (ownerEl.kind === 'eventBasedGateway') {
      const scopeKey = owner.scopeKey;
      this.finish(inst, owner, ownerEl);
      const flow = ownerEl.outgoing.find((f) => this.model(inst.processId).flows[f].target === elementId)!;
      inst.takenFlows[flow] = (inst.takenFlows[flow] ?? 0) + 1;
      const ei: ElementInstance = { key: this.nextKey(), instanceKey: inst.key, elementId, scopeKey, locals: {}, startedAt: this.now };
      this.state.elements[ei.key] = ei;
      this.log(inst.key, elementId, 'activated');
      return this.completeElement(ei, variables);
    }
    // intermediate catch event
    this.completeElement(owner, variables);
  }

  private runBoundary(inst: ProcessInstance, el: BpmnElement, scopeKey: string | undefined, variables: Vars) {
    const ei: ElementInstance = { key: this.nextKey(), instanceKey: inst.key, elementId: el.id, scopeKey, locals: {}, startedAt: this.now };
    this.state.elements[ei.key] = ei;
    this.log(inst.key, el.id, 'activated');
    this.completeElement(ei, variables);
  }

  // ------------------------------------------------------------------ multi-instance
  private activateMultiInstance(inst: ProcessInstance, el: BpmnElement, scopeKey: string | undefined) {
    const body: ElementInstance = { key: this.nextKey(), instanceKey: inst.key, elementId: el.id, scopeKey, locals: {}, startedAt: this.now };
    this.state.elements[body.key] = body;
    this.log(inst.key, el.id, 'activated', 'multi-instance body');
    let items: unknown;
    try { items = toPlain(evaluate(el.multiInstance!.collection, this.scope(body, true), this.now)); } catch (e) { return this.block(body, 'activate', 'EXTRACT_VALUE_ERROR', e); }
    if (!Array.isArray(items)) return this.block(body, 'activate', 'EXTRACT_VALUE_ERROR', new Error(`Expected result of the expression '${el.multiInstance!.collection}' to be 'ARRAY', but was '${items === null ? 'NULL' : typeof items}'.`));
    body.mi = { total: items.length, done: 0, next: 0, outputs: new Array(items.length).fill(null), items };
    if (!items.length) return this.miDone(inst, body, el);
    const n = el.multiInstance!.sequential ? 1 : items.length;
    for (let i = 0; i < n; i++) this.startInner(inst, body, el);
  }

  private startInner(inst: ProcessInstance, body: ElementInstance, el: BpmnElement) {
    const i = body.mi!.next++;
    const ei: ElementInstance = {
      key: this.nextKey(), instanceKey: inst.key, elementId: el.id, scopeKey: body.key, startedAt: this.now, miIndex: i,
      locals: { [el.multiInstance!.element]: body.mi!.items[i], loopCounter: i + 1 },
    };
    this.state.elements[ei.key] = ei;
    this.log(inst.key, el.id, 'activated', `instance ${i + 1} of ${body.mi!.total}`);
    try {
      for (const m of el.inputs) ei.locals[m.target] = toPlain(evaluate(m.source, this.scope(ei, true), this.now));
    } catch (e) {
      return this.block(ei, 'activate', 'EXTRACT_VALUE_ERROR', e);
    }
    this.behave(ei);
  }

  private innerCompleted(inst: ProcessInstance, ei: ElementInstance, el: BpmnElement) {
    const body = this.state.elements[ei.scopeKey!];
    if (!body?.mi) return;
    const mi = el.multiInstance!;
    if (mi.outputElement) {
      const s = (n: string) => (n in ei.locals ? ei.locals[n] : this.scope(body)(n));
      body.mi.outputs[ei.miIndex!] = toPlain(evaluate(mi.outputElement, s, this.now));
    }
    body.mi.done++;
    if (mi.sequential && body.mi.next < body.mi.total) return this.startInner(inst, body, el);
    if (body.mi.done === body.mi.total) this.miDone(inst, body, el);
  }

  private miDone(inst: ProcessInstance, body: ElementInstance, el: BpmnElement) {
    const outputs = el.multiInstance!.outputCollection ? { [el.multiInstance!.outputCollection]: body.mi!.outputs } : {};
    const parentScope = body.scopeKey ? this.state.elements[body.scopeKey] : undefined;
    for (const [k, v] of Object.entries(outputs)) this.setVariable(inst, parentScope, k, v, false);
    this.cleanupOwned(body.key);
    delete this.state.elements[body.key];
    inst.completedElements[el.id] = (inst.completedElements[el.id] ?? 0) + 1;
    this.log(inst.key, el.id, 'completed', 'multi-instance body');
    if (el.outgoing.length === 0) return this.scopeMaybeDone(inst, body.scopeKey);
    this.take(inst, el.outgoing, body.scopeKey);
  }

  // ------------------------------------------------------------------ helpers
  private scope(ei: ElementInstance, parentOnly = false): (n: string) => unknown {
    const vars = parentOnly
      ? { ...this.visibleVars(ei.scopeKey ? this.state.elements[ei.scopeKey] : undefined), ...(ei.scopeKey ? {} : this.state.instances[ei.instanceKey].vars), ...(ei.miIndex !== undefined ? ei.locals : {}) }
      : this.visibleVars(ei);
    return (n) => vars[n];
  }

  private block(ei: ElementInstance, phase: 'activate' | 'complete', type: Incident['type'], e: unknown, vars?: Vars) {
    ei.blocked = { phase, vars };
    this.raise(ei, type, e instanceof Error ? e.message : String(e));
  }

  private raise(ei: ElementInstance, type: Incident['type'], message: string, jobKey?: string) {
    const inst = this.instance(ei.instanceKey);
    const inc: Incident = { key: this.nextKey(), instanceKey: inst.key, elementInstanceKey: ei.key, elementId: ei.elementId, processId: inst.processId, type, message, jobKey, state: 'ACTIVE', createdAt: this.now };
    this.state.incidents[inc.key] = inc;
    this.count('incidentsCreated', type);
    this.log(inst.key, ei.elementId, 'incident', message);
  }

  private activatedJob(jobKey: string): Job {
    const job = this.state.jobs[jobKey];
    if (!job) throw new EngineError('NOT_FOUND', `Job ${jobKey} not found`);
    if (job.state !== 'ACTIVATED') throw new EngineError('INVALID_STATE', `Job ${jobKey} is not activated`);
    return job;
  }
}

export type { FeelValue };
