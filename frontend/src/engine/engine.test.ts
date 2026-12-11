import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Engine, newState } from './engine';
import { evaluate, unaryTest, toPlain } from './feel';
import { evaluateDecision } from './dmn';
import { parseDmn } from './model';

const dir = new URL('../../../processes/', import.meta.url);
const read = (f: string) => readFileSync(new URL(f, dir), 'utf8');
const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T09:00:00Z');

function engine() {
  const e = new Engine(newState(T0));
  e.deploy({ bpmn: [read('access-request.bpmn'), read('access-grant.bpmn'), read('joiner-onboarding.bpmn')], dmn: [read('approval-routing.dmn')], forms: ['approval-decision', 'manual-provisioning', 'welcome-checklist', 'access-review'].map((f) => read(`${f}.form`)) });
  return e;
}
const request = (over: Record<string, unknown> = {}) => ({
  requestId: 'R-1', requesterId: 'E10033', beneficiaryId: 'E10033', beneficiaryName: 'Ferenc Oláh', beneficiaryType: 'internal',
  managerId: 'E10010', appCode: 'CRM', appName: 'Customer CRM', ownerId: 'E10004', role: 'Reader', roleValidityDays: 365,
  privileged: false, risk: 'low', provisioning: 'ldap-group', requiredCourse: 'DP-101', justification: 'Weekly pipeline review', requestedByManager: false, ...over,
});
/** Runs every open job with a handler (or completes it) until none is left. */
function work(e: Engine, handlers: Record<string, (vars: Record<string, unknown>, key: string) => void> = {}) {
  for (let i = 0; i < 50; i++) {
    const types = [...new Set(Object.values(e.state.jobs).filter((j) => j.state === 'ACTIVATABLE').map((j) => j.type))];
    if (!types.length) return;
    for (const t of types) for (const j of e.activateJobs(t, 'test', 10, 60_000)) {
      if (handlers[t]) handlers[t](j.variables, j.key); else e.completeJob(j.key, {});
    }
  }
}
const tasks = (e: Engine) => Object.values(e.state.userTasks);
const decide = (e: Engine, elementId: string, decision: string, by = 'someone') => {
  const t = tasks(e).find((x) => x.elementId === elementId);
  assert.ok(t, `expected an open task ${elementId}, open: ${tasks(e).map((x) => x.elementId).join(', ')}`);
  e.completeUserTask(t.key, { decision, comment: decision === 'reject' ? 'not needed' : null, decidedBy: by });
  return t;
};
const where = (e: Engine, key: string) => e.activeElements(key).map((x) => x.elementId).sort();

test('FEEL: paths, logic, functions, durations', () => {
  const v = { a: { b: 3 }, list: [1, 5, 2], s: 'x', t: true };
  assert.equal(evaluate('=a.b + 1', v), 4);
  assert.equal(evaluate('a.b > 2 and t', v), true);
  assert.equal(evaluate('min(list)', v), 1);
  assert.equal(evaluate('max([a.b, 10])', v), 10);
  assert.equal(evaluate('not(t)', v), false);
  assert.equal(evaluate('missing = null', v), true);
  assert.equal(evaluate('if a.b > 5 then "big" else "small"', v), 'small');
  assert.equal(toPlain(evaluate('duration("P" + string(30) + "D")', v)), 'P30D');
  assert.equal(toPlain(evaluate('date and time("2026-12-01T09:00:00Z") + duration("P1D")', v)), '2026-12-02T09:00:00.000Z');
  assert.equal((toPlain(evaluate('{x: 1, y: x + 1}', v)) as Record<string, unknown>).y, 2);
  assert.equal(evaluate('"P" in ["P", "Q"]', v), true);
  assert.ok(unaryTest('"high","medium"', 'medium'));
  assert.ok(unaryTest('[1..5]', 5) && !unaryTest('[1..5[', 5));
  assert.ok(unaryTest('< 10', 3) && unaryTest('not("low")', 'high') && unaryTest('-', 'anything'));
});

test('DMN: approval routing', () => {
  const [table] = parseDmn(read('approval-routing.dmn'));
  const route = (o: Record<string, unknown>) => evaluateDecision(table, { requestedByManager: false, beneficiaryType: 'internal', privileged: false, risk: 'low', ...o }).value;
  assert.deepEqual(route({}), { managerApproval: true, securityApproval: false, validDays: 365 });
  assert.deepEqual(route({ privileged: true }), { managerApproval: true, securityApproval: true, validDays: 30 });
  assert.deepEqual(route({ privileged: true, requestedByManager: true }), { managerApproval: false, securityApproval: true, validDays: 30 });
  assert.deepEqual(route({ beneficiaryType: 'external', risk: 'high' }), { managerApproval: true, securityApproval: true, validDays: 90 });
  assert.deepEqual(route({ requestedByManager: true }), { managerApproval: false, securityApproval: false, validDays: 365 });
  assert.deepEqual(route({ risk: 'medium', requestedByManager: true }), { managerApproval: false, securityApproval: false, validDays: 365 });
});

const lifecycle = (e: Engine) => ({
  'start-access-lifecycle': (vars: Record<string, unknown>, k: string) => { e.publishMessage('access-granted', String(vars.requestId), vars); e.completeJob(k); },
});
const grantOf = (e: Engine, requestId: string) => Object.values(e.state.instances).find((i) => i.processId === 'access-grant' && i.vars.requestId === requestId)!;

test('happy path: manager, owner, LDAP provisioning, notification; the grant then expires after its validity', () => {
  const e = engine();
  const p = e.createInstance('access-request', request({ roleValidityDays: 60 }));
  work(e);
  assert.deepEqual(where(e, p.key), ['Task_managerApproval']);
  const t = tasks(e)[0];
  assert.equal(t.assignee, 'E10010');
  assert.equal(t.dueDate, new Date(T0 + 5 * DAY).toISOString());
  decide(e, 'Task_managerApproval', 'approve', 'E10010');
  assert.equal(tasks(e)[0].assignee, 'E10004');
  decide(e, 'Task_ownerApproval', 'approve', 'E10004');
  const seen: string[] = [];
  work(e, { ...lifecycle(e), 'provision-access': (_, k) => { seen.push('provision'); e.completeJob(k, { grantId: 'G-1' }); }, notify: (_, k) => { seen.push('notify'); e.completeJob(k); } });
  assert.deepEqual(seen, ['provision', 'notify']);
  assert.equal(p.state, 'COMPLETED');
  assert.equal(p.completedElements.End_granted, 1);
  assert.equal(p.vars.validDays, 60);
  assert.equal(p.vars.managerDecidedBy, 'E10010');
  assert.equal(p.takenFlows.Flow_Gw_managerNeeded_Gw_managerJoin, undefined);
  const g = grantOf(e, 'R-1');
  assert.equal(g.vars.grantId, 'G-1');
  assert.equal(g.vars.expiresAt, new Date(T0 + 60 * DAY).toISOString());
  assert.equal(e.publishMessage('access-granted', 'R-1', {}), 0, 'one grant process per request');
  e.advance(59 * DAY);
  assert.deepEqual(where(e, g.key), ['Gw_wait']);
  e.advance(1 * DAY);
  work(e);
  assert.equal(g.state, 'COMPLETED');
  assert.equal(g.completedElements.End_ended, 1);
});

test('long grants are reviewed by the owner every 90 days', () => {
  const e = engine();
  e.createInstance('access-request', request());
  work(e); decide(e, 'Task_managerApproval', 'approve'); decide(e, 'Task_ownerApproval', 'approve'); work(e, lifecycle(e));
  const g = grantOf(e, 'R-1');
  e.advance(90 * DAY);
  const review = tasks(e)[0];
  assert.equal(review.elementId, 'Task_review');
  assert.equal(review.assignee, 'E10004');
  e.completeUserTask(review.key, { decision: 'keep', decidedBy: 'E10004' });
  assert.deepEqual(where(e, g.key), ['Gw_wait']);
  e.advance(90 * DAY);
  e.completeUserTask(tasks(e)[0].key, { decision: 'remove', decidedBy: 'E10004' });
  work(e);
  assert.equal(g.state, 'COMPLETED');
  assert.equal(g.vars.reviewDecision, 'remove');
  assert.equal(g.takenFlows['Flow_Gw_stillNeeded_Gw_loop'], 1);
});

test('privileged role: security officers as candidate group, at most 30 days', () => {
  const e = engine();
  const p = e.createInstance('access-request', request({ role: 'Administrator', privileged: true, roleValidityDays: 90 }));
  work(e);
  decide(e, 'Task_managerApproval', 'approve'); decide(e, 'Task_ownerApproval', 'approve');
  const sec = tasks(e)[0];
  assert.equal(sec.elementId, 'Task_securityApproval');
  assert.deepEqual(sec.candidateGroups, ['security-officers']);
  assert.equal(sec.assignee, undefined);
  decide(e, 'Task_securityApproval', 'approve');
  work(e);
  assert.equal(p.vars.validDays, 30);
});

test('manager asks for a low-risk role: no manager step', () => {
  const e = engine();
  const p = e.createInstance('access-request', request({ requestedByManager: true, requesterId: 'E10010' }));
  work(e);
  assert.deepEqual(where(e, p.key), ['Task_ownerApproval']);
  assert.equal(p.takenFlows.Flow_Gw_managerNeeded_Gw_managerJoin, 1);
});

test('rule violation: BPMN error caught at the boundary, requester notified, ends as not granted', () => {
  const e = engine();
  const p = e.createInstance('access-request', request());
  const templates: string[] = [];
  work(e, {
    'check-request-rules': (_, k) => e.throwError(k, 'REQUEST_RULE_VIOLATION', 'training missing', { refusalReason: 'DP-101 is not completed' }),
    notify: (_, k) => { templates.push(e.state.jobs[k].headers.template); e.completeJob(k); },
  });
  assert.equal(p.state, 'COMPLETED');
  assert.equal(p.completedElements.End_declined, 1);
  assert.deepEqual(templates, ['declined']);
  assert.equal(p.vars.lastDecision, 'refused');
  assert.equal(p.vars.lastComment, 'DP-101 is not completed');
});

test('rejection by the owner', () => {
  const e = engine();
  const p = e.createInstance('access-request', request());
  work(e); decide(e, 'Task_managerApproval', 'approve'); decide(e, 'Task_ownerApproval', 'reject'); work(e);
  assert.equal(p.completedElements.End_declined, 1);
  assert.equal(p.vars.lastStep, 'owner');
  assert.equal(p.vars.lastComment, 'not needed');
});

test('reminders every 2 days (twice), then the request expires after 7 days', () => {
  const e = engine();
  const p = e.createInstance('access-request', request());
  work(e);
  const reminders: string[] = [];
  const h = { notify: (_: unknown, k: string) => { reminders.push(e.state.jobs[k].headers.template); e.completeJob(k); } };
  e.advance(2 * DAY); work(e, h);
  e.advance(2 * DAY); work(e, h);
  e.advance(2 * DAY); work(e, h);
  assert.deepEqual(reminders, ['reminder-manager', 'reminder-manager']);
  assert.deepEqual(where(e, p.key), ['Task_managerApproval']);
  e.advance(1 * DAY); work(e, h);
  assert.equal(p.state, 'COMPLETED');
  assert.equal(p.vars.lastDecision, 'expired');
  assert.deepEqual(reminders.at(-1), 'declined');
  assert.equal(Object.keys(e.state.userTasks).length, 0);
});

test('provisioning failures: retries with back-off, then an incident; resolving it lets the worker try again', () => {
  const e = engine();
  const p = e.createInstance('access-request', request());
  work(e); decide(e, 'Task_managerApproval', 'approve'); decide(e, 'Task_ownerApproval', 'approve');
  let attempts = 0;
  const ldapDown = { 'provision-access': (_: unknown, k: string) => { attempts++; const j = e.state.jobs[k]; e.failJob(k, j.retries - 1, 'LDAP server unavailable', 10_000); } };
  for (let i = 0; i < 6; i++) { work(e, ldapDown); e.advance(10_000); }
  assert.equal(attempts, 5);
  const [inc] = e.incidentsOf(p.key);
  assert.equal(inc.type, 'JOB_NO_RETRIES');
  assert.equal(inc.elementId, 'Task_provision');
  e.resolveIncident(inc.key);
  work(e);
  assert.equal(p.completedElements.End_granted, 1);
  assert.equal(e.incidentsOf(p.key).length, 0);
});

test('manual provisioning goes to the app admins', () => {
  const e = engine();
  const p = e.createInstance('access-request', request({ appCode: 'ERP', provisioning: 'manual' }));
  work(e); decide(e, 'Task_managerApproval', 'approve'); decide(e, 'Task_ownerApproval', 'approve');
  const t = tasks(e)[0];
  assert.equal(t.elementId, 'Task_manualProvision');
  assert.deepEqual(t.candidateGroups, ['app-admins']);
  e.completeUserTask(t.key, { reference: 'CHG-1042', decidedBy: 'E10007' });
  work(e);
  assert.equal(p.vars.provisioningReference, 'CHG-1042');
  assert.equal(p.completedElements.End_granted, 1);
});

test('withdrawal message interrupts everything via the event subprocess', () => {
  const e = engine();
  const p = e.createInstance('access-request', request());
  work(e);
  assert.equal(e.publishMessage('access-request-withdrawn', 'R-other'), 0);
  assert.equal(e.publishMessage('access-request-withdrawn', 'R-1'), 1);
  assert.equal(tasks(e).length, 0);
  work(e);
  assert.equal(p.state, 'COMPLETED');
  assert.equal(p.completedElements.End_withdrawn, 1);
  assert.equal(Object.keys(e.state.timers).length, 0);
});

test('revocation message ends granted access before it expires', () => {
  const e = engine();
  e.createInstance('access-request', request());
  work(e); decide(e, 'Task_managerApproval', 'approve'); decide(e, 'Task_ownerApproval', 'approve'); work(e, lifecycle(e));
  const g = grantOf(e, 'R-1');
  assert.equal(e.publishMessage('access-revocation-requested', 'R-1', { revokedBecause: 'leaver' }), 1);
  const order: string[] = [];
  work(e, { 'revoke-access': (_, k) => { order.push('revoke'); e.completeJob(k); }, notify: (_, k) => { order.push('notify'); e.completeJob(k); } });
  assert.deepEqual(order, ['revoke', 'notify']);
  assert.equal(g.state, 'COMPLETED');
  assert.equal(g.vars.revokedBecause, 'leaver');
  assert.equal(Object.keys(e.state.timers).length, 0);
});

test('unhandled BPMN error becomes an incident', () => {
  const e = engine();
  const p = e.createInstance('access-request', request());
  work(e); decide(e, 'Task_managerApproval', 'approve'); decide(e, 'Task_ownerApproval', 'approve');
  work(e, { 'provision-access': (_, k) => e.throwError(k, 'SOMETHING', 'boom') });
  assert.equal(e.incidentsOf(p.key)[0].type, 'UNHANDLED_ERROR_EVENT');
});

test('onboarding: parallel branches, one access request per default role, waits for the start date', () => {
  const e = engine();
  const startDate = new Date(T0 + 10 * DAY).toISOString();
  const p = e.createInstance('joiner-onboarding', {
    employeeId: 'E10080', displayName: 'Lili Varga', employeeType: 'internal', managerId: 'E10010', startDate,
    defaultAccess: [
      { requestId: 'R-10', appCode: 'CRM', appName: 'Customer CRM', ownerId: 'E10004', role: 'Reader', roleValidityDays: 365, privileged: false, risk: 'low', provisioning: 'ldap-group', requiredCourse: 'DP-101' },
      { requestId: 'R-11', appCode: 'DWH', appName: 'Data warehouse', ownerId: 'E10014', role: 'Analyst', roleValidityDays: 365, privileged: false, risk: 'low', provisioning: 'ldap-group', requiredCourse: 'DP-101' },
    ],
  });
  work(e);
  const children = Object.values(e.state.instances).filter((i) => i.parent?.instanceKey === p.key);
  assert.equal(children.length, 2);
  assert.equal(children[0].vars.requestedByManager, true);
  assert.equal(children[0].vars.requesterId, 'E10010');
  assert.deepEqual(tasks(e).map((t) => t.elementId), ['Task_ownerApproval', 'Task_ownerApproval']);
  for (const t of tasks(e)) e.completeUserTask(t.key, { decision: 'approve', decidedBy: 'owner' });
  work(e, lifecycle(e));
  assert.deepEqual(where(e, p.key), ['Catch_startDate']);
  assert.equal(Object.values(e.state.instances).filter((i) => i.processId === 'access-grant' && i.state === 'ACTIVE').length, 2);
  assert.deepEqual(p.vars.accessOutcomes, [{ app: 'CRM', role: 'Reader', outcome: 'approve' }, { app: 'DWH', role: 'Analyst', outcome: 'approve' }]);
  e.advance(10 * DAY); work(e);
  assert.deepEqual(where(e, p.key), ['Task_welcome']);
  e.completeUserTask(tasks(e)[0].key, { decidedBy: 'E10010' });
  assert.equal(p.state, 'COMPLETED');
});

test('state survives JSON round-trip', () => {
  const e = engine();
  e.createInstance('access-request', request()); work(e);
  const copy = new Engine(JSON.parse(JSON.stringify(e.state)));
  copy.deploy({ bpmn: [read('access-request.bpmn'), read('access-grant.bpmn')], dmn: [read('approval-routing.dmn')] });
  decide(copy, 'Task_managerApproval', 'approve');
  assert.equal(tasks(copy)[0].elementId, 'Task_ownerApproval');
});
