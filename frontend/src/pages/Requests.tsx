import { useMemo, useState } from 'react';
import { errorText, useApp, useDemo } from '../app';
import { applications, role as findRole } from '../demo/directory';
import type { Demo, RequestView } from '../demo/service';
import { evaluateDecision } from '../engine/dmn';
import { Empty, Field, StatusChip, ago } from '../components/ui';

export function RequestsPage() {
  const demo = useDemo();
  const { user } = useApp();
  const me = demo.dir.employee(user)!;
  const reports = demo.dir.reports(user);
  const mine = demo.requests((r) => r.beneficiaryId === user || r.requesterId === user);
  const team = demo.requests((r) => reports.some((e) => e.id === r.beneficiaryId) && r.requesterId !== user && r.source !== 'load');
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Access requests</h1>
          <p className="intro">Every request runs as a BPMN process instance: rules, approvals chosen by a decision table, provisioning by a worker, then the granted access lives on in its own process until it ends.</p>
        </div>
      </div>
      <div className="split">
        <section aria-labelledby="ask-h" className="card">
          <h2 id="ask-h">Ask for access</h2>
          <NewRequest demo={demo} actorId={user} reports={reports.map((r) => ({ id: r.id, name: r.name }))} meName={me.name} />
        </section>
        <section aria-labelledby="mine-h">
          <h2 id="mine-h">Your requests</h2>
          {mine.length ? <div className="req-list">{mine.map((r) => <RequestCard key={r.id} r={r} />)}</div> : <Empty title="No requests yet">Ask for a role on the left – it starts a process instance.</Empty>}
          {reports.length > 0 && (
            <>
              <h2>Your team’s requests</h2>
              {team.length ? <div className="req-list">{team.slice(0, 12).map((r) => <RequestCard key={r.id} r={r} />)}</div> : <Empty title="Nothing from your team" />}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function NewRequest({ demo, actorId, reports, meName }: { demo: Demo; actorId: string; reports: { id: string; name: string }[]; meName: string }) {
  const { toast } = useApp();
  const [forId, setFor] = useState(actorId);
  const [appCode, setApp] = useState('CRM');
  const [roleName, setRole] = useState('');
  const [why, setWhy] = useState('');
  const [error, setError] = useState('');
  const app = applications.find((a) => a.code === appCode)!;
  const role = findRole(appCode, roleName);
  const beneficiary = demo.dir.employee(forId)!;
  const route = useMemo(() => {
    if (!role) return null;
    const table = demo.engine.decisions['approval-routing'];
    const r = evaluateDecision(table, { requestedByManager: forId !== actorId, beneficiaryType: beneficiary.type, privileged: role.privileged, risk: role.risk }).value as { managerApproval: boolean; securityApproval: boolean; validDays: number };
    return { ...r, days: Math.min(r.validDays, role.validityDays) };
  }, [role, forId, actorId, beneficiary.type, demo]);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      const r = demo.submitRequest(actorId, { beneficiaryId: forId, appCode, role: roleName, justification: why });
      toast(`${r.id} started: ${r.status.label}`);
      setWhy(''); setRole('');
    } catch (err) { setError(errorText(err)); }
  };
  return (
    <form className="form" onSubmit={submit} noValidate>
      {reports.length > 0 && (
        <Field label="For">
          <select value={forId} onChange={(e) => setFor(e.target.value)}>
            <option value={actorId}>Myself ({meName})</option>
            {reports.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </Field>
      )}
      <Field label="Application" hint={app.requiredCourse ? `Requires a valid ${app.requiredCourse} training completion.` : undefined}>
        <select value={appCode} onChange={(e) => { setApp(e.target.value); setRole(''); }}>
          {applications.map((a) => <option key={a.code} value={a.code}>{a.name}</option>)}
        </select>
      </Field>
      <fieldset>
        <legend>Role</legend>
        <div className="radio-row" role="radiogroup">
          {app.roles.map((r) => (
            <label key={r.name} className={roleName === r.name ? 'on' : ''}>
              <input type="radio" name="role" value={r.name} checked={roleName === r.name} onChange={() => setRole(r.name)} />
              {r.name}{r.privileged && <span className="tag priv">privileged</span>}
            </label>
          ))}
        </div>
      </fieldset>
      <Field label="Why do you need it?" hint="At least 15 characters. The approvers see this.">
        <textarea rows={3} value={why} onChange={(e) => setWhy(e.target.value)} />
      </Field>
      {route && (
        <p className="route-preview" data-testid="route-preview">
          <strong>Approval path</strong> (from the decision table):{' '}
          {[route.managerApproval && `manager (${demo.dir.name(beneficiary.managerId)})`, `application owner (${demo.dir.name(app.ownerId)})`, route.securityApproval && 'a security officer'].filter(Boolean).join(' → ')}
          . Valid for {route.days} days{app.provisioning === 'manual' ? ', provisioned by an administrator' : ', provisioned automatically'}.
        </p>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="form-actions start"><button className="btn primary" type="submit" disabled={!roleName}>Send request</button></div>
    </form>
  );
}

export function steps(demo: Demo, r: RequestView): { name: string; state: 'done' | 'here' | 'bad' | 'skip' | '' }[] {
  const e = demo.engine;
  const inst = e.state.instances[r.instanceKey];
  if (!inst) return [];
  const v = inst.vars as Record<string, unknown>;
  const routing = v.routing as { managerApproval?: boolean; securityApproval?: boolean } | undefined;
  const active = new Set(e.activeElements(inst.key).map((x) => x.elementId));
  const broken = new Set(e.incidentsOf(inst.key).map((x) => x.elementId));
  const declinedAt = inst.completedElements.End_declined ? String(v.lastStep) : '';
  const out: ReturnType<typeof steps> = [];
  out.push({ name: 'Rules', state: declinedAt === 'rules' ? 'bad' : inst.completedElements.Task_checkRules ? 'done' : active.has('Task_checkRules') ? 'here' : '' });
  for (const [step, label, el, needed] of [
    ['manager', 'Manager', 'Task_managerApproval', routing ? routing.managerApproval : !v.requestedByManager],
    ['owner', 'Owner', 'Task_ownerApproval', true],
    ['security', 'Security', 'Task_securityApproval', routing ? routing.securityApproval : r.privileged],
  ] as const) {
    if (routing && !needed) { out.push({ name: label, state: 'skip' }); continue; }
    if (!needed) continue;
    out.push({ name: label, state: declinedAt === step ? 'bad' : v[`${step}Decision`] === 'approve' ? 'done' : active.has(el) ? 'here' : '' });
  }
  const provEls = ['Task_provision', 'Task_manualProvision'];
  out.push({ name: 'Provision', state: provEls.some((x) => broken.has(x)) ? 'bad' : provEls.some((x) => inst.completedElements[x]) ? 'done' : provEls.some((x) => active.has(x)) ? 'here' : '' });
  const grant = r.grantInstanceKey ? e.state.instances[r.grantInstanceKey] : undefined;
  out.push({ name: grant?.state === 'COMPLETED' ? 'Ended' : 'Active', state: grant ? (grant.state === 'ACTIVE' ? 'here' : 'done') : '' });
  return out;
}

function RequestCard({ r }: { r: RequestView }) {
  const demo = useDemo();
  const { user, toast } = useApp();
  const inst = demo.engine.state.instances[r.instanceKey];
  const canWithdraw = inst?.state === 'ACTIVE' && (user === r.requesterId || user === r.beneficiaryId) && !inst.completedElements.Task_provision && !inst.completedElements.Task_manualProvision;
  const grant = r.grantInstanceKey ? demo.engine.state.instances[r.grantInstanceKey] : undefined;
  const act = (fn: () => void, ok: string) => { try { fn(); toast(ok); } catch (e) { toast(errorText(e), 'error'); } };
  return (
    <article className="req" data-testid={`request-${r.id}`}>
      <header>
        <h3><a href={`#/instances/${r.instanceKey}`}>{r.role} in {r.appName}</a>{r.privileged && <span className="tag priv">privileged</span>}</h3>
        <StatusChip status={r.status} />
      </header>
      <div className="meta">
        {r.id} · {r.beneficiaryId === user ? 'for you' : `for ${demo.dir.name(r.beneficiaryId)}`}{r.requesterId !== r.beneficiaryId && ` · asked by ${demo.dir.name(r.requesterId)}`} · {ago(demo.now, r.createdAt)}
      </div>
      <ol className="steps" aria-label="Progress">{steps(demo, r).map((s) => <li key={s.name} className={s.state}>{s.name}</li>)}</ol>
      {r.status.detail && <div className="why">{r.status.detail}</div>}
      {(canWithdraw || grant?.state === 'ACTIVE') && (
        <div className="action-bar">
          {canWithdraw && <button className="btn small" type="button" onClick={() => act(() => demo.withdraw(user, r.id), `${r.id} withdrawn`)}>Withdraw</button>}
          {grant?.state === 'ACTIVE' && <button className="btn small danger" type="button" onClick={() => act(() => demo.revoke(user, r.id, 'no longer needed'), 'Access revoked')}>End access</button>}
          {grant && <a className="btn small" href={`#/instances/${grant.key}`}>Grant lifecycle</a>}
        </div>
      )}
    </article>
  );
}
