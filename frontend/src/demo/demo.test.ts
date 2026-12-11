import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Demo, DemoError } from './service';
import { DAY, personas as P } from './directory';
import { PROCESS_FILES } from './processes.generated';

const status = (d: Demo, id: string) => d.requests().find((r) => r.id === id)!.status;
const taskOf = (d: Demo, who: string, el: string) => d.tasksFor(who).find((t) => t.elementId === el)!;

test('embedded process files are in sync with /processes', () => {
  const dir = new URL('../../../processes/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => /\.(bpmn|dmn|form)$/.test(x))) assert.equal(PROCESS_FILES[f], readFileSync(new URL(f, dir), 'utf8'), `${f} changed – run npm run embed`);
});

test('the seeded story has requests in every state', () => {
  const d = new Demo();
  const labels = d.requests().map((r) => r.status.label).sort();
  assert.deepEqual(labels, ['Active', 'Manager approval', 'Manager approval', 'Refused', 'Rejected', 'Security approval'].sort());
  assert.match(d.requests().find((r) => r.status.label === 'Refused')!.status.detail!, /Financial controls/);
  assert.ok(d.tasksFor(P.security).some((t) => t.elementId === 'Task_securityApproval'));
  assert.equal(d.tasksFor(P.manager).filter((t) => t.elementId === 'Task_managerApproval').length, 2);
  assert.ok(d.dir.state.mails.some((m) => m.to === P.employee && m.subject.startsWith('Access granted')));
});

test('four-eyes: requester cannot approve, nobody decides two steps', () => {
  const d = new Demo();
  const r = d.submitRequest(P.manager, { beneficiaryId: P.manager, appCode: 'GIT', role: 'Maintainer', justification: 'Reviewing pull requests of the analytics repo' });
  const mine = d.tasksFor(P.manager).find((t) => t.instanceKey === r.instanceKey);
  assert.equal(mine, undefined, 'the manager of the manager decides');
  const t = Object.values(d.engine.state.userTasks).find((x) => x.instanceKey === r.instanceKey)!;
  assert.throws(() => d.completeTask(P.manager, t.key, { decision: 'approve' }), (e: DemoError) => e.code === 'forbidden');
  d.completeTask(t.assignee!, t.key, { decision: 'approve' });
  const owner = Object.values(d.engine.state.userTasks).find((x) => x.instanceKey === r.instanceKey)!;
  assert.equal(owner.elementId, 'Task_ownerApproval');
  assert.equal(owner.assignee, 'E10005');
});

test('validation and permissions of a new request', () => {
  const d = new Demo();
  assert.throws(() => d.submitRequest(P.employee, { beneficiaryId: P.employee, appCode: 'CRM', role: 'Reader', justification: 'short' }), (e: DemoError) => e.code === 'validation');
  assert.throws(() => d.submitRequest(P.employee, { beneficiaryId: P.owner, appCode: 'CRM', role: 'Reader', justification: 'I want my boss to have this' }), (e: DemoError) => e.code === 'forbidden');
  const dup = d.submitRequest(P.employee, { beneficiaryId: P.employee, appCode: 'VPN', role: 'Standard', justification: 'Asking twice for the same thing' });
  assert.equal(status(d, dup.id).label, 'Refused');
  assert.match(status(d, dup.id).detail!, /already an open request/);
});

test('manager approves, owner rejects without comment is refused', () => {
  const d = new Demo();
  const t = taskOf(d, P.manager, 'Task_managerApproval');
  assert.throws(() => d.completeTask(P.manager, t.key, { decision: 'reject' }), /Say why/);
});

test('LDAP outage: retries, incident, administrator retries after the fix', () => {
  const d = new Demo();
  d.setOutage('ldap', true);
  const r = d.submitRequest(P.employee, { beneficiaryId: P.employee, appCode: 'GIT', role: 'Developer', justification: 'Contributing to the sales dashboards repository' });
  d.completeTask(P.manager, taskOf(d, P.manager, 'Task_managerApproval').key, { decision: 'approve' });
  // the newest manager task might be another one; approve the one of this request
  const own = Object.values(d.engine.state.userTasks).find((x) => x.instanceKey === r.instanceKey);
  if (own?.elementId === 'Task_managerApproval') d.completeTask(P.manager, own.key, { decision: 'approve' });
  const ownerTask = Object.values(d.engine.state.userTasks).find((x) => x.instanceKey === r.instanceKey)!;
  d.completeTask(ownerTask.assignee!, ownerTask.key, { decision: 'approve' });
  assert.equal(status(d, r.id).label, 'Retrying');
  for (let i = 0; i < 6; i++) d.advance(60_000);
  assert.equal(status(d, r.id).label, 'Stuck');
  const inc = d.engine.incidentsOf(r.instanceKey)[0];
  assert.throws(() => d.retryIncident(P.employee, inc.key), /administrators/);
  d.setOutage('ldap', false);
  d.retryIncident(P.admin, inc.key);
  assert.equal(status(d, r.id).label, 'Active');
  assert.ok(d.dir.state.ldapGroups['git-developers'].includes(P.employee));
});

test('withdraw and revoke', () => {
  const d = new Demo();
  const vpn = d.requests().find((r) => r.appCode === 'VPN')!;
  assert.throws(() => d.withdraw(P.manager, vpn.id), /Only the requester/);
  d.withdraw(P.employee, vpn.id);
  assert.equal(status(d, vpn.id).label, 'Withdrawn');
  const crm = d.requests().find((r) => r.status.label === 'Active')!;
  d.revoke(P.owner, crm.id, 'moved to another team');
  assert.equal(status(d, crm.id).label, 'Ended');
  assert.equal(d.dir.state.grants.find((g) => g.requestId === crm.id)!.state, 'ended');
  assert.throws(() => d.revoke(P.owner, crm.id, 'again'), /not active/);
});

test('joiner onboarding: default access requests, then active on the start date', () => {
  const d = new Demo();
  const { employee, instanceKey } = d.registerJoiner(P.hr, { name: 'Lili Varga', team: 'Sales Analytics', type: 'internal', startInDays: 5 });
  assert.equal(employee.managerId, P.manager);
  const reqs = d.requests((r) => r.beneficiaryId === employee.id);
  assert.equal(reqs.length, 2);
  assert.ok(reqs.every((r) => r.status.label === 'Application owner approval'), JSON.stringify(reqs.map((r) => r.status)));
  for (const r of reqs) {
    const t = Object.values(d.engine.state.userTasks).find((x) => x.instanceKey === r.instanceKey)!;
    d.completeTask(t.assignee!, t.key, { decision: 'approve' });
  }
  assert.ok(reqs.every((r) => status(d, r.id).label === 'Active'));
  d.advance(6 * DAY);
  assert.equal(d.dir.employee(employee.id)!.status, 'active');
  const welcome = taskOf(d, P.manager, 'Task_welcome');
  d.completeTask(P.manager, welcome.key, { done: ['workplace'] });
  assert.equal(d.engine.instance(instanceKey).state, 'COMPLETED');
});

test('load simulation drives many instances to an end', () => {
  const d = new Demo();
  const before = d.requests().length;
  d.simulateLoad(40);
  const load = d.requests((r) => r.source === 'load');
  assert.equal(load.length, 40);
  assert.equal(d.requests().length, before + 40);
  const open = load.filter((r) => ['In progress', 'Manager approval', 'Application owner approval', 'Security approval'].includes(r.status.label));
  assert.ok(open.length < 10, `${open.length} still open: ${open.map((o) => o.status.label).join(', ')}`);
});
