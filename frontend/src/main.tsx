import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { AppContext, useAppState, useRoute } from './app';
import { Shell } from './components/Shell';
import { Toasts } from './components/ui';
import { RequestsPage } from './pages/Requests';
import { TasksPage } from './pages/Tasks';
import { InstancePage, ProcessesPage } from './pages/Processes';
import { DecisionsPage } from './pages/Decisions';
import { MonitoringPage } from './pages/Monitoring';
import { MailPage } from './pages/Mail';
import { JoinersPage } from './pages/Joiners';

function Page() {
  const [path] = useRoute();
  const m = /^\/instances\/(\d+)/.exec(path);
  if (m) return <InstancePage instanceKey={m[1]} />;
  if (path.startsWith('/tasks')) return <TasksPage />;
  if (path.startsWith('/processes')) return <ProcessesPage />;
  if (path.startsWith('/decisions')) return <DecisionsPage />;
  if (path.startsWith('/monitoring')) return <MonitoringPage />;
  if (path.startsWith('/mail')) return <MailPage />;
  if (path.startsWith('/joiners')) return <JoinersPage />;
  return <RequestsPage />;
}

function App() {
  const state = useAppState();
  const [path] = useRoute();
  return (
    <AppContext.Provider value={state}>
      <Shell><div key={`${path}:${state.user}`}><Page /></div></Shell>
      <Toasts items={state.toasts} />
    </AppContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
