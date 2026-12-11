import { errorText, useApp, useDemo, useRoute } from '../app';
import { FormView } from '../components/FormView';
import { Empty, ago, fmt } from '../components/ui';
import { APPROVAL_STEPS } from '../demo/service';

export function TasksPage() {
  const demo = useDemo();
  const { user, toast } = useApp();
  const [, navigate, query] = useRoute();
  const tasks = demo.tasksFor(user);
  const selected = tasks.find((t) => t.key === query.get('task')) ?? tasks[0];
  const vars = selected ? demo.taskVars(selected) : {};
  const blocked = selected ? demo.cannotComplete(user, selected) : null;
  const form = selected?.formId ? demo.engine.forms[selected.formId] : undefined;
  const inst = selected ? demo.engine.state.instances[selected.instanceKey] : undefined;
  const complete = (values: Record<string, unknown>) => {
    try {
      demo.completeTask(user, selected!.key, values);
      toast(values.decision === 'reject' ? 'Rejected – the requester is notified' : 'Done – the process moved on');
      navigate('/tasks');
    } catch (e) { toast(errorText(e), 'error'); }
  };
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Tasks</h1>
          <p className="intro">User tasks of the processes that are assigned to you or to a group you belong to. The forms are the Camunda forms deployed with the process.</p>
        </div>
      </div>
      {!tasks.length ? <Empty title="Nothing to decide">Switch persona at the top right – the manager, the CRM owner and the security officer usually have something waiting.</Empty> : (
        <div className="tasks-grid">
          <ul className="task-list" aria-label="Open tasks">
            {tasks.map((t) => {
              const v = demo.taskVars(t);
              const late = t.dueDate && Date.parse(t.dueDate) < demo.now;
              return (
                <li key={t.key}>
                  <button type="button" className={t.key === selected?.key ? 'on' : ''} onClick={() => navigate(`/tasks?task=${t.key}`)}>
                    <strong>{t.name}</strong>
                    <span>{String(v.beneficiaryName ?? v.displayName ?? '')}{v.role ? ` – ${String(v.role)} in ${String(v.appName)}` : ''}</span>
                    <span className="meta">{t.assignee ? 'Assigned to you' : `Group: ${t.candidateGroups.join(', ')}`} · {ago(demo.now, t.createdAt)}{t.dueDate && <> · <span className={`due${late ? ' late' : ''}`}>due {fmt(t.dueDate)}</span></>}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          {selected && (
            <section className="card" aria-label={selected.name} key={selected.key}>
              <p className="meta muted" style={{ marginTop: 0 }}>
                {selected.name} · {String(vars.requestId ?? '')} · <a href={`#/instances/${selected.instanceKey}`}>process instance {selected.instanceKey}</a>
              </p>
              {APPROVAL_STEPS[selected.elementId] && (
                <dl className="facts" style={{ marginBottom: '1rem' }}>
                  <div><dt>Asked by</dt><dd>{demo.dir.name(String(vars.requesterId))}</dd></div>
                  <div><dt>Risk</dt><dd>{String(vars.risk)}{vars.privileged ? ' · privileged' : ''}</dd></div>
                  <div><dt>Valid for</dt><dd>{String(vars.validDays ?? '')} days</dd></div>
                  {['manager', 'owner'].filter((s) => vars[`${s}Decision`]).map((s) => <div key={s}><dt>{s === 'manager' ? 'Manager' : 'Owner'}</dt><dd>{vars[`${s}Decision`] === 'approve' ? 'approved' : String(vars[`${s}Decision`])} by {demo.dir.name(String(vars[`${s}DecidedBy`]))}</dd></div>)}
                </dl>
              )}
              {!selected.assignee && <p className="note">Any member of <strong>{selected.candidateGroups.join(', ')}</strong> can complete this task – except someone who asked for it or already decided an earlier step.</p>}
              {blocked && <p className="blocked" role="note">{blocked}</p>}
              {form ? <FormView form={form} vars={vars} onSubmit={complete} disabled={!!blocked} submitLabel={selected.elementId === 'Task_manualProvision' ? 'Mark as provisioned' : 'Complete task'} /> : <p>No form.</p>}
              {inst && <p className="sub" style={{ marginTop: '1rem' }}>Process: {demo.engine.model(inst.processId).name} · started {fmt(inst.startedAt)}</p>}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
