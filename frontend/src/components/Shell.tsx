import { useState, type ReactNode } from 'react';
import { useApp, useDemo, useRoute } from '../app';
import { personas } from '../demo/directory';

const PERSONAS: [keyof typeof personas, string][] = [
  ['employee', 'Employee'], ['manager', 'Manager'], ['owner', 'Application owner (CRM)'], ['security', 'Security officer'], ['admin', 'IT administrator'], ['hr', 'HR'],
];

export function Shell({ children }: { children: ReactNode }) {
  const demo = useDemo();
  const { user, setUser } = useApp();
  const [path] = useRoute();
  const [open, setOpen] = useState(false);
  const me = demo.dir.employee(user);
  const tasks = demo.tasksFor(user).length;
  const incidents = Object.values(demo.engine.state.incidents).filter((i) => i.state === 'ACTIVE').length;
  const mails = demo.dir.state.mails.filter((m) => m.to === user).length;
  const link = (href: string, label: string, badge?: ReactNode) => {
    const on = href === '#/' ? path === '/' : path.startsWith(href.slice(1));
    return <a href={href} className={on ? 'on' : ''} aria-current={on ? 'page' : undefined} onClick={() => setOpen(false)}>{label}{badge}</a>;
  };
  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to content</a>
      <header className="band">
        <div className="band-inner">
          <a className="brand" href="#/" aria-label="Aegis Flow home">
            <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true"><path d="M16 2 4 7v8c0 7.5 5 12.8 12 15 7-2.2 12-7.5 12-15V7z" fill="none" stroke="currentColor" strokeWidth="2.2" /><path d="M10 15h5l2-4 3 9 2-5h2" fill="none" stroke="#fff" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" /></svg>
            Aegis <span>Flow</span>
          </a>
          <button className="menu-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>Menu</button>
          <nav className={`nav${open ? ' open' : ''}`} aria-label="Main">
            {link('#/', 'Requests')}
            {link('#/tasks', 'Tasks', tasks ? <span className="badge urgent" aria-label={`${tasks} open`}>{tasks}</span> : null)}
            {me?.groups.includes('hr') && link('#/joiners', 'Joiners')}
            {link('#/processes', 'Processes', incidents ? <span className="badge" style={{ background: '#b3261e' }} aria-label={`${incidents} incidents`}>{incidents}</span> : null)}
            {link('#/decisions', 'Decisions')}
            {link('#/monitoring', 'Monitoring')}
            {link('#/mail', 'Mail', mails ? <span className="badge" aria-label={`${mails} mails`}>{mails}</span> : null)}
          </nav>
          <Clock />
          <label className="persona">
            Signed in as
            <select value={user} onChange={(e) => setUser(e.target.value)} aria-label="Switch persona">
              {PERSONAS.map(([k, label]) => <option key={k} value={personas[k]}>{demo.dir.name(personas[k])} – {label}</option>)}
            </select>
          </label>
        </div>
      </header>
      <div className="demo-note"><p>Demo: the BPMN and DMN files of the repository run in a small engine in your browser, with the C# workers ported to TypeScript. Time is simulated – use the clock to jump ahead. Changes stay in this browser.</p></div>
      <main id="main" tabIndex={-1}>{children}</main>
    </>
  );
}

function Clock() {
  const demo = useDemo();
  const { live, setLive } = useApp();
  const t = new Date(demo.now);
  const label = t.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return (
    <div className="clock" aria-label="Simulated clock">
      <span className={`live-dot${live ? ' on' : ''}`} aria-hidden="true" />
      <time dateTime={t.toISOString()} data-testid="clock">{label}</time>
      <button type="button" className={live ? 'on' : ''} aria-pressed={live} onClick={() => setLive(!live)} title="Let the clock run in real time">{live ? 'Live' : 'Paused'}</button>
      <button type="button" onClick={() => demo.advance(3_600_000)} aria-label="Plus one hour">+1h</button>
      <button type="button" onClick={() => demo.advance(86_400_000)} aria-label="Plus one day">+1d</button>
      <button type="button" onClick={() => demo.advance(7 * 86_400_000)} aria-label="Plus seven days">+7d</button>
    </div>
  );
}
