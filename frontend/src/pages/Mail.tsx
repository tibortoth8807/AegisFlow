import { useApp, useDemo } from '../app';
import { Empty, fmt } from '../components/ui';

export function MailPage() {
  const demo = useDemo();
  const { user } = useApp();
  const mails = demo.dir.state.mails.filter((m) => m.to === user);
  return (
    <div className="page narrow">
      <div className="page-head">
        <div>
          <h1>Mail</h1>
          <p className="intro">What the notify worker sent to {demo.dir.name(user)}. With Docker this goes to Mailpit (http://localhost:8025).</p>
        </div>
      </div>
      {mails.length ? (
        <ul className="mails">
          {mails.map((m) => (
            <li key={m.id}>
              <div className="meta"><span>To {demo.dir.employee(m.to)?.email}</span><time>{fmt(m.at)}</time></div>
              <h3>{m.subject}</h3>
              <p>{m.body}</p>
              {m.requestId && <p className="sub">{m.requestId} · template “{m.template}”</p>}
            </li>
          ))}
        </ul>
      ) : <Empty title="No mail" />}
    </div>
  );
}
