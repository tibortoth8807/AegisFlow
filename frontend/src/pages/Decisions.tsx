import { useState } from 'react';
import { useDemo } from '../app';
import { Field } from '../components/ui';
import { evaluateDecision } from '../engine/dmn';

export function DecisionsPage() {
  const demo = useDemo();
  const table = demo.engine.decisions['approval-routing'];
  const [inp, setInp] = useState({ requestedByManager: false, beneficiaryType: 'internal', privileged: false, risk: 'low' });
  const result = evaluateDecision(table, inp);
  const evaluated = demo.engine.state.metrics.decisions[table.id] ?? 0;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{table.name}</h1>
          <p className="intro">A DMN decision table, called by the “Determine approvers” business rule task. Who has to approve is business policy, so it lives in a table the business can read and change – not in an if/else in the code. Hit policy {table.hitPolicy}: the first matching row wins. Evaluated {evaluated} times in this demo.</p>
        </div>
      </div>
      <section className="card wide" aria-labelledby="try-h">
        <h2 id="try-h">Try it</h2>
        <div className="try">
          <label className="check"><input type="checkbox" checked={inp.requestedByManager} onChange={(e) => setInp({ ...inp, requestedByManager: e.target.checked })} /> Requested by the manager</label>
          <Field label="Beneficiary type"><select value={inp.beneficiaryType} onChange={(e) => setInp({ ...inp, beneficiaryType: e.target.value })}><option>internal</option><option>external</option></select></Field>
          <label className="check"><input type="checkbox" checked={inp.privileged} onChange={(e) => setInp({ ...inp, privileged: e.target.checked })} /> Privileged role</label>
          <Field label="Risk of the role"><select value={inp.risk} onChange={(e) => setInp({ ...inp, risk: e.target.value })}><option>low</option><option>medium</option><option>high</option></select></Field>
        </div>
        <p className="result" data-testid="dmn-result">routing = {JSON.stringify(result.value)}</p>
      </section>
      <div className="table-wrap">
        <table className="dmn">
          <thead>
            <tr>
              <th className="hit">{table.hitPolicy[0]}</th>
              {table.inputs.map((i) => <th key={i.id} className="in">{i.label}<div className="sub"><code>{i.expression}</code> · {i.type}</div></th>)}
              {table.outputs.map((o) => <th key={o.id} className="out">{o.label}<div className="sub"><code>{o.name}</code> · {o.type}</div></th>)}
              <th>Annotation</th>
            </tr>
          </thead>
          <tbody>
            {table.rules.map((r, n) => (
              <tr key={r.id} className={result.matchedRules.includes(r.id) ? 'hit' : ''}>
                <td className="n">{n + 1}</td>
                {r.inputEntries.map((e, i) => <td key={i}><code>{e}</code></td>)}
                {r.outputEntries.map((e, i) => <td key={i}><code>{e}</code></td>)}
                <td className="desc">{r.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="sub" style={{ marginTop: '0.75rem' }}>The validity is capped once more in the process: <code>validDays = min([routing.validDays, roleValidityDays])</code> (an output mapping of the business rule task).</p>
    </div>
  );
}
