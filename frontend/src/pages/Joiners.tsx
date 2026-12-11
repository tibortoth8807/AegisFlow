import { useState } from 'react';
import { errorText, useApp, useDemo } from '../app';
import { Empty, Field, fmtDate } from '../components/ui';
import { teamDefaults } from '../demo/directory';

export function JoinersPage() {
  const demo = useDemo();
  const { user, toast } = useApp();
  const [name, setName] = useState('');
  const [team, setTeam] = useState('Sales Analytics');
  const [type, setType] = useState<'internal' | 'external'>('internal');
  const [days, setDays] = useState(7);
  const [error, setError] = useState('');
  const runs = Object.values(demo.engine.state.instances).filter((i) => i.processId === 'joiner-onboarding').sort((a, b) => b.startedAt - a.startedAt);
  const submit = (e: React.FormEvent) => {
    e.preventDefault(); setError('');
    try {
      const r = demo.registerJoiner(user, { name, team, type, startInDays: days });
      toast(`${r.employee.name} registered – onboarding ${r.instanceKey} started`);
      setName('');
    } catch (err) { setError(errorText(err)); }
  };
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Joiners</h1>
          <p className="intro">Registering a joiner starts the onboarding process: account, mandatory trainings and one access request per default role of the team – in parallel – then the start date.</p>
        </div>
      </div>
      <div className="split">
        <section className="card" aria-labelledby="j-h">
          <h2 id="j-h">Register a joiner</h2>
          <form className="form" onSubmit={submit} noValidate>
            <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="First and last name" /></Field>
            <Field label="Team" hint={`Default access: ${(teamDefaults[team] ?? []).map((d) => `${d.role} in ${d.appCode}`).join(', ') || 'none'}`}>
              <select value={team} onChange={(e) => setTeam(e.target.value)}>{Object.keys(teamDefaults).sort().map((t) => <option key={t}>{t}</option>)}</select>
            </Field>
            <div className="row">
              <Field label="Type"><select value={type} onChange={(e) => setType(e.target.value as 'internal')}><option value="internal">Internal</option><option value="external">External</option></select></Field>
              <Field label="Starts in (days)"><input type="number" min={1} max={60} value={days} onChange={(e) => setDays(Number(e.target.value))} /></Field>
            </div>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="form-actions start"><button className="btn primary" type="submit">Register and start onboarding</button></div>
          </form>
        </section>
        <section aria-labelledby="runs-h">
          <h2 id="runs-h">Onboarding runs</h2>
          {runs.length ? (
            <div className="table-wrap"><table className="grid">
              <thead><tr><th>Joiner</th><th>Start date</th><th>Where now</th></tr></thead>
              <tbody>{runs.map((i) => (
                <tr key={i.key}>
                  <td><a href={`#/instances/${i.key}`}>{String(i.vars.displayName)}</a><div className="sub">{demo.dir.employee(String(i.vars.employeeId))?.team}</div></td>
                  <td className="num">{fmtDate(String(i.vars.startDate))}</td>
                  <td>{i.state === 'ACTIVE' ? [...new Set(demo.engine.activeElements(i.key).map((e) => demo.engine.model(i.processId).elements[e.elementId]?.name))].join(', ') : 'Onboarded'}</td>
                </tr>
              ))}</tbody>
            </table></div>
          ) : <Empty title="No joiners yet">Register one – then follow the requests on the Processes page.</Empty>}
        </section>
      </div>
    </div>
  );
}
