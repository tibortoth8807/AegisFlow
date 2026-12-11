import { useMemo, useState } from 'react';
import { errorText, useApp, useDemo, useRoute } from '../app';
import { Diagram, type Overlay } from '../components/Diagram';
import { Empty, fmt } from '../components/ui';
import type { Demo } from '../demo/service';
import type { ProcessInstance } from '../engine/engine';

const ORDER = ['access-request', 'access-grant', 'joiner-onboarding'];

function summary(demo: Demo, i: ProcessInstance) {
  const v = i.vars;
  if (i.processId === 'joiner-onboarding') return `${String(v.displayName)} joins ${demo.dir.employee(String(v.employeeId))?.team ?? ''}`;
  return `${String(v.requestId ?? '')} · ${String(v.beneficiaryName ?? '')} · ${String(v.role ?? '')} in ${String(v.appName ?? '')}`;
}

export function ProcessesPage() {
  const demo = useDemo();
  const [, navigate, query] = useRoute();
  const pid = query.get('p') ?? 'access-request';
  const [filter, setFilter] = useState<'running' | 'incidents' | 'finished'>(query.get('f') as never ?? 'running');
  const [element, setElement] = useState<string | undefined>();
  const model = demo.engine.model(pid);
  const all = Object.values(demo.engine.state.instances).filter((i) => i.processId === pid);
  const overlay = useMemo<Overlay>(() => {
    const active: Record<string, number> = {}, incidents: Record<string, number> = {};
    for (const ei of Object.values(demo.engine.state.elements)) {
      const inst = demo.engine.state.instances[ei.instanceKey];
      if (inst?.processId !== pid || ei.mi) continue;
      const el = model.elements[ei.elementId];
      if (el?.kind === 'subProcess') continue;
      active[ei.elementId] = (active[ei.elementId] ?? 0) + 1;
    }
    for (const i of Object.values(demo.engine.state.incidents)) if (i.state === 'ACTIVE' && i.processId === pid) incidents[i.elementId] = (incidents[i.elementId] ?? 0) + 1;
    const done: Record<string, number> = {};
    for (const i of all) for (const [k, n] of Object.entries(i.completedElements)) done[k] = (done[k] ?? 0) + n;
    return { active, incidents, done };
  }, [demo, demo.engine.state.seq, demo.engine.now, pid]); // eslint-disable-line react-hooks/exhaustive-deps
  const withIncident = new Set(Object.values(demo.engine.state.incidents).filter((i) => i.state === 'ACTIVE').map((i) => i.instanceKey));
  const rows = all
    .filter((i) => (filter === 'running' ? i.state === 'ACTIVE' : filter === 'incidents' ? withIncident.has(i.key) : i.state !== 'ACTIVE'))
    .filter((i) => !element || demo.engine.activeElements(i.key).some((e) => e.elementId === element) || (filter === 'finished' && i.completedElements[element]))
    .sort((a, b) => b.startedAt - a.startedAt);
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Processes</h1>
          <p className="intro">What Camunda Operate shows: every deployed process, where its instances are waiting right now and which ones are stuck.</p>
        </div>
      </div>
      <nav className="proc-tabs" aria-label="Processes">
        {ORDER.map((id) => {
          const m = demo.engine.model(id);
          const running = Object.values(demo.engine.state.instances).filter((i) => i.processId === id && i.state === 'ACTIVE').length;
          return (
            <a key={id} href={`#/processes?p=${id}`} className={id === pid ? 'on' : ''} aria-current={id === pid ? 'page' : undefined} onClick={() => setElement(undefined)}>
              <strong>{m.name}</strong><span className="meta">{id} · {running} running</span>
            </a>
          );
        })}
      </nav>
      <p className="muted" style={{ marginTop: 0 }}>{model.documentation}</p>
      <Diagram model={model} overlay={overlay} selected={element} onSelect={(id) => setElement(id === element ? undefined : id)} showCounts initialZoom={pid === 'access-request' ? 0.62 : 0.9} />
      <div className="counts">
        <span><b>{all.filter((i) => i.state === 'ACTIVE').length}</b>running</span>
        <span className={withIncident.size ? 'alert' : ''}><b>{all.filter((i) => withIncident.has(i.key)).length}</b>with incidents</span>
        <span><b>{all.filter((i) => i.state === 'COMPLETED').length}</b>completed</span>
        <span><b>{all.filter((i) => i.state === 'TERMINATED').length}</b>cancelled</span>
      </div>
      <div className="tabs" role="tablist">
        {(['running', 'incidents', 'finished'] as const).map((f) => (
          <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>{f === 'running' ? 'Running' : f === 'incidents' ? 'Incidents' : 'Finished'}</button>
        ))}
        {element && <button onClick={() => setElement(undefined)}>at “{model.elements[element]?.name || element}” ✕</button>}
      </div>
      {rows.length ? (
        <div className="table-wrap">
          <table className="grid">
            <thead><tr><th>Instance</th><th>What</th><th>Started</th><th>Where now</th></tr></thead>
            <tbody>
              {rows.slice(0, 60).map((i) => (
                <tr key={i.key} className={withIncident.has(i.key) ? 'late' : ''}>
                  <td className="num"><a href={`#/instances/${i.key}`}>{i.key}</a></td>
                  <td>{summary(demo, i)}</td>
                  <td className="num">{fmt(i.startedAt)}</td>
                  <td>{i.state === 'ACTIVE' ? [...new Set(demo.engine.activeElements(i.key).map((e) => model.elements[e.elementId]?.name || e.elementId))].join(', ') : i.state === 'COMPLETED' ? `ended: ${endName(model, i)}` : 'cancelled'}{withIncident.has(i.key) && <span className="tag late">incident</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty title="No instances here" />}
      {rows.length > 60 && <p className="pager-info">Showing the newest 60 of {rows.length}.</p>}
      <p className="sub" style={{ marginTop: '1rem' }}><button className="btn small" onClick={() => navigate(`/decisions`)}>See the decision table</button></p>
    </div>
  );
}

const endName = (model: ReturnType<Demo['engine']['model']>, i: ProcessInstance) => {
  const end = Object.keys(i.completedElements).map((id) => model.elements[id]).filter((e) => e?.kind === 'endEvent' && e.name).pop();
  return end?.name ?? 'completed';
};

export function InstancePage({ instanceKey }: { instanceKey: string }) {
  const demo = useDemo();
  const { user, toast } = useApp();
  const [element, setElement] = useState<string | undefined>();
  const inst = demo.engine.state.instances[instanceKey];
  if (!inst) return <div className="page"><Empty title="Process instance not found">It may belong to an older demo state.</Empty></div>;
  const model = demo.engine.model(inst.processId);
  const active: Record<string, number> = {};
  for (const ei of demo.engine.activeElements(inst.key)) if (!ei.mi && model.elements[ei.elementId]?.kind !== 'subProcess') active[ei.elementId] = (active[ei.elementId] ?? 0) + 1;
  const incidents = demo.engine.incidentsOf(inst.key);
  const incidentMap = Object.fromEntries(incidents.map((i) => [i.elementId, 1]));
  const children = Object.values(demo.engine.state.instances).filter((i) => i.parent?.instanceKey === inst.key);
  const grant = Object.values(demo.engine.state.instances).find((i) => i.processId === 'access-grant' && i.messageKey === inst.vars.requestId && inst.processId === 'access-request');
  const origin = inst.processId === 'access-grant' ? demo.dir.state.requests.find((r) => r.id === inst.messageKey) : undefined;
  const log = demo.engine.state.log.filter((l) => l.instanceKey === inst.key && (!element || l.elementId === element));
  const isAdmin = demo.dir.employee(user)?.groups.includes('app-admins');
  const act = (fn: () => void, ok: string) => { try { fn(); toast(ok); } catch (e) { toast(errorText(e), 'error'); } };
  const job = Object.values(demo.engine.state.jobs).find((j) => j.instanceKey === inst.key);
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <p className="muted" style={{ margin: 0 }}><a href={`#/processes?p=${inst.processId}`}>{model.name}</a> · instance {inst.key}</p>
          <h1>{summary(demo, inst)}</h1>
          <p className="intro">
            {inst.state === 'ACTIVE' ? 'Running' : inst.state === 'COMPLETED' ? `Completed – ${endName(model, inst)}` : 'Cancelled'} · started {fmt(inst.startedAt)}{inst.endedAt && ` · ended ${fmt(inst.endedAt)}`}
            {inst.parent && <> · called by <a href={`#/instances/${inst.parent.instanceKey}`}>{inst.parent.instanceKey}</a></>}
            {origin && <> · started by the message of <a href={`#/instances/${origin.instanceKey}`}>{origin.id}</a></>}
            {grant && <> · continues in <a href={`#/instances/${grant.key}`}>access grant {grant.key}</a></>}
          </p>
        </div>
        {inst.state === 'ACTIVE' && isAdmin && <div className="head-actions"><button className="btn danger" onClick={() => act(() => demo.engine.cancelInstance(inst.key), 'Instance cancelled')}>Cancel instance</button></div>}
      </div>
      {incidents.map((i) => (
        <div className="incident" key={i.key} role="alert">
          <div>
            <strong>Incident at “{model.elements[i.elementId]?.name}”</strong> <span className="tag late">{i.type}</span>
            <p>{i.message}</p>
            <p className="sub">Raised {fmt(i.createdAt)}. {isAdmin ? 'Fix the cause (Monitoring → outages), then retry.' : 'An IT administrator can retry it.'}</p>
          </div>
          <button className="btn" disabled={!isAdmin} onClick={() => act(() => demo.retryIncident(user, i.key), 'Retried')}>Retry</button>
        </div>
      ))}
      {job?.state === 'FAILED' && <p className="note">“{model.elements[job.elementId]?.name}” failed: {job.errorMessage} – {job.retries} retries left, next attempt {fmt(job.retryAt)}.</p>}
      <Diagram model={model} selected={element} onSelect={(id) => setElement(id === element ? undefined : id)}
        overlay={{ active, incidents: incidentMap, done: inst.completedElements, taken: inst.takenFlows }} initialZoom={inst.processId === 'access-request' ? 0.62 : 0.9} />
      <div className="three" style={{ marginTop: '1.25rem' }}>
        <section className="card">
          <h2>Variables</h2>
          <div style={{ maxHeight: 520, overflow: 'auto' }}><table className="grid compact vars"><tbody>
            {Object.entries(inst.vars).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => <tr key={k}><td>{k}</td><td>{JSON.stringify(v)}</td></tr>)}
          </tbody></table></div>
        </section>
        <section className="card">
          <h2>History{element && <> at “{model.elements[element]?.name || element}”</>}</h2>
          <ol className="log" reversed>
            {log.slice().reverse().map((l, n) => (
              <li key={n} className={l.event === 'incident' ? 'ev-incident' : ''}>
                <time>{new Date(l.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</time>
                <span><strong>{model.elements[l.elementId]?.name || (model.elements[l.elementId]?.kind.endsWith('Gateway') ? 'gateway' : l.elementId === inst.processId ? model.name : l.elementId)}</strong> {l.event}{l.detail && ` – ${l.detail}`}</span>
              </li>
            ))}
          </ol>
        </section>
        <section className="card">
          <h2>Related</h2>
          {children.length ? <ul className="plain">{children.map((c) => <li key={c.key}><a href={`#/instances/${c.key}`}>{summary(demo, c)}</a> <span className="sub">{c.state.toLowerCase()}</span></li>)}</ul> : <p className="muted">No called instances.</p>}
          {element && model.elements[element] && <ElementInfo demo={demo} id={element} processId={inst.processId} />}
        </section>
      </div>
    </div>
  );
}

function ElementInfo({ demo, id, processId }: { demo: Demo; id: string; processId: string }) {
  const el = demo.engine.model(processId).elements[id];
  const rows: [string, string | undefined][] = [
    ['Type', el.kind], ['Job type', el.jobType], ['Retries', el.retries], ['Assignee', el.assignee], ['Candidate groups', el.candidateGroups],
    ['Form', el.formId], ['Decision', el.decisionId], ['Called process', el.calledProcessId], ['Timer', el.timer && `${el.timer.type}: ${el.timer.value}`],
    ['Message', el.message && `${el.message.name} (key ${el.message.correlationKey || '—'})`], ['Error code', el.isError ? el.errorCode ?? 'any' : undefined],
    ['Headers', el.headers && JSON.stringify(el.headers)], ['Inputs', el.inputs.length ? el.inputs.map((m) => `${m.target} ← ${m.source}`).join('\n') : undefined],
    ['Outputs', el.outputs.length ? el.outputs.map((m) => `${m.target} ← ${m.source}`).join('\n') : undefined],
  ];
  return (
    <>
      <h3>{el.name || el.id}</h3>
      {el.documentation && <p className="sub">{el.documentation}</p>}
      <table className="grid compact vars"><tbody>{rows.filter(([, v]) => v).map(([k, v]) => <tr key={k}><td>{k}</td><td className="prewrap">{v}</td></tr>)}</tbody></table>
    </>
  );
}
