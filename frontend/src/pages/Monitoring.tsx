import { useState } from 'react';
import { errorText, useApp, useDemo, type Sample } from '../app';

const COLORS = ['#c9a24b', '#4fb3a9', '#8fa8ff', '#e98aa5', '#b6d36b', '#f0a35e', '#a78bfa', '#6fdc9a'];

/** The demo's version of grafana/dashboards/aegis-flow.json – same panels, same queries, fed from the browser engine. */
export function MonitoringPage() {
  const demo = useDemo();
  const { samples, toast, reset } = useApp();
  const out = demo.dir.state.outages;
  const last = samples.at(-1);
  const [confirmReset, setConfirmReset] = useState(false);
  const act = (fn: () => void, ok: string) => { try { fn(); toast(ok); } catch (e) { toast(errorText(e), 'error'); } };
  const processes = ['access-request', 'access-grant', 'joiner-onboarding'];
  const jobTypes = [...new Set(samples.flatMap((s) => Object.keys(s.jobsCompleted)))].sort();
  const rate = (pick: (s: Sample) => number, window = 5) => samples.map((s, i) => {
    const prev = samples[Math.max(0, i - window)];
    const dt = (s.t - prev.t) / 1000;
    return dt > 0 ? (pick(s) - pick(prev)) / dt : 0;
  });
  const p95 = jobTypes.map((t) => {
    const d = demo.workLog.filter((x) => x.type === t).slice(-300).map((x) => x.ms).sort((a, b) => a - b);
    return { t, v: d.length ? d[Math.min(d.length - 1, Math.floor(d.length * 0.95))] : 0 };
  });
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Monitoring</h1>
          <p className="intro">The panels of the Grafana dashboard that ships with the repository (Prometheus scrapes Camunda, the API and the workers). Here they are fed by the browser engine, sampled every second. Break something and watch.</p>
        </div>
      </div>
      <div className="controls">
        <button type="button" className={`switch${out.ldap ? ' down' : ''}`} aria-pressed={out.ldap} onClick={() => act(() => demo.setOutage('ldap', !out.ldap), out.ldap ? 'LDAP is back' : 'LDAP is down – provisioning will fail')}>
          LDAP server: {out.ldap ? 'down' : 'up'}
        </button>
        <button type="button" className={`switch${out.mail ? ' down' : ''}`} aria-pressed={out.mail} onClick={() => act(() => demo.setOutage('mail', !out.mail), out.mail ? 'Mail server is back' : 'Mail server is down')}>
          Mail server: {out.mail ? 'down' : 'up'}
        </button>
        <button type="button" className="btn" onClick={() => act(() => demo.simulateLoad(25), '25 requests started; approvers decide right away')}>Simulate 25 requests</button>
        <button type="button" className={`btn${confirmReset ? ' danger' : ''}`} onClick={() => { if (confirmReset) { reset(); setConfirmReset(false); toast('Demo reset'); } else setConfirmReset(true); }}>{confirmReset ? 'Click again to reset everything' : 'Reset demo'}</button>
      </div>
      <div className="panels">
        <Panel title="Running process instances" q="sum by (process) (aegisflow_camunda_process_instances_active)"
          series={processes.map((p) => ({ name: p, data: samples.map((s) => s.active[p] ?? 0) }))} />
        <Panel title="Jobs completed per second" q='sum by (job_type) (rate(aegisflow_jobs_handled_total{outcome="completed"}[1m]))'
          series={jobTypes.map((t) => ({ name: t, data: rate((s) => s.jobsCompleted[t] ?? 0) }))} />
        <Panel title="Open user tasks" q="sum(aegisflow_camunda_user_tasks_open)" stat={last?.tasks ?? 0} series={[{ name: 'tasks', data: samples.map((s) => s.tasks) }]} />
        <Panel title="Open incidents" q="sum(aegisflow_camunda_incidents_active)" stat={last?.incidents ?? 0} alert={(last?.incidents ?? 0) > 0}
          series={[{ name: 'incidents', data: samples.map((s) => s.incidents), color: '#ff8a80' }]} />
        <Panel title="Failed job attempts per minute" q='sum(rate(aegisflow_jobs_handled_total{outcome="failed"}[5m])) * 60'
          series={[{ name: 'failed', data: rate((s) => s.jobsFailed, 10).map((x) => x * 60), color: '#f0a35e' }]} />
        <section className="panel" aria-label="Job handling time">
          <h3>Job handling time, p95</h3>
          <p className="q">histogram_quantile(0.95, sum by (le, job_type) (rate(aegisflow_job_duration_seconds_bucket[5m])))</p>
          <Bars items={p95} />
        </section>
      </div>
      <p className="sub" style={{ marginTop: '1rem' }}>Alert rules in <code>ops/prometheus/alerts.yml</code>: an incident open for more than 5 minutes, failing job attempts, a worker that stopped polling, approvals waiting longer than 5 days.</p>
    </div>
  );
}

function Panel({ title, q, series, stat, alert }: { title: string; q: string; series: { name: string; data: number[]; color?: string }[]; stat?: number; alert?: boolean }) {
  const W = 320, H = 110, pad = 22;
  const max = Math.max(1, ...series.flatMap((s) => s.data));
  const n = Math.max(2, ...series.map((s) => s.data.length));
  const x = (i: number) => pad + (i / (n - 1)) * (W - pad - 4);
  const y = (v: number) => H - 14 - (v / max) * (H - 24);
  return (
    <section className="panel" aria-label={title}>
      <h3>{title}</h3>
      <p className="q" title={q}>{q}</p>
      {stat !== undefined && <div className={`stat${alert ? ' alert' : ''}`}>{stat}</div>}
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`${title} over the last ${n} seconds`}>
        {[0, 0.5, 1].map((f) => <g key={f}><line x1={pad} x2={W} y1={y(max * f)} y2={y(max * f)} stroke="#25304d" /><text x={0} y={y(max * f) + 3}>{fmtN(max * f)}</text></g>)}
        {series.map((s, k) => s.data.length > 1 && (
          <polyline key={s.name} fill="none" stroke={s.color ?? COLORS[k % COLORS.length]} strokeWidth={1.8} points={s.data.map((v, i) => `${x(i + n - s.data.length)},${y(v)}`).join(' ')} />
        ))}
        <text x={pad} y={H - 1}>−{n}s</text><text x={W - 20} y={H - 1}>now</text>
      </svg>
      {series.length > 1 && <div className="legend">{series.map((s, k) => <span key={s.name}><i style={{ background: s.color ?? COLORS[k % COLORS.length] }} />{s.name} {fmtN(s.data.at(-1) ?? 0)}</span>)}</div>}
    </section>
  );
}

function Bars({ items }: { items: { t: string; v: number }[] }) {
  if (!items.length) return <p className="q">No jobs yet.</p>;
  const max = Math.max(1, ...items.map((i) => i.v));
  return (
    <svg viewBox={`0 0 320 ${items.length * 18 + 4}`} width="100%" role="img" aria-label="p95 handling time per job type">
      {items.map((i, k) => (
        <g key={i.t} transform={`translate(0,${k * 18 + 2})`}>
          <text x={0} y={11}>{i.t}</text>
          <rect x={130} y={2} height={11} width={(i.v / max) * 150} fill={COLORS[k % COLORS.length]} rx={2} />
          <text x={135 + (i.v / max) * 150} y={11}>{Math.round(i.v)} ms</text>
        </g>
      ))}
    </svg>
  );
}

const fmtN = (v: number) => (v >= 10 || v === 0 ? String(Math.round(v)) : v.toFixed(1));
