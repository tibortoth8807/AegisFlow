import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Demo, DemoError } from './demo/service';
import { personas } from './demo/directory';
import { EngineError } from './engine/engine';

export interface Sample {
  t: number; sim: number; active: Record<string, number>; tasks: number; incidents: number;
  jobsCompleted: Record<string, number>; jobsFailed: number; started: number; completed: number;
}
interface AppState {
  demo: Demo;
  user: string;
  setUser: (id: string) => void;
  live: boolean;
  setLive: (on: boolean) => void;
  samples: Sample[];
  toast: (text: string, kind?: 'ok' | 'error') => void;
  reset: () => void;
}
export const AppContext = createContext<AppState>(null as unknown as AppState);
export const useApp = () => useContext(AppContext);

/** Re-renders whenever the demo changes; returns the demo. */
export function useDemo(): Demo {
  const { demo } = useApp();
  const [, setV] = useState(0);
  useEffect(() => demo.subscribe(() => setV((x) => x + 1)), [demo]);
  return demo;
}

export function useRoute(): [string, (to: string) => void, URLSearchParams] {
  const read = () => window.location.hash.replace(/^#/, '') || '/';
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const [path, query = ''] = route.split('?');
  const navigate = useCallback((to: string) => { window.location.hash = to; }, []);
  return [path, navigate, useMemo(() => new URLSearchParams(query), [query])];
}

export function errorText(e: unknown) {
  if (e instanceof DemoError || e instanceof EngineError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

export function useAppState(): AppState & { toasts: { id: number; text: string; kind: string }[] } {
  const [demo, setDemo] = useState(() => Demo.load());
  const [user, setUserState] = useState(() => { try { return localStorage.getItem('aegisflow-user') ?? personas.employee; } catch { return personas.employee; } });
  const [live, setLive] = useState(true);
  const [samples, setSamples] = useState<Sample[]>([]);
  const [toasts, setToasts] = useState<{ id: number; text: string; kind: string }[]>([]);
  const toast = useCallback((text: string, kind: 'ok' | 'error' = 'ok') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 6000 : 3500);
  }, []);
  const setUser = useCallback((id: string) => { setUserState(id); try { localStorage.setItem('aegisflow-user', id); } catch { /* ignore */ } }, []);

  // the live clock: one simulated second per second, workers poll, metrics are sampled
  useEffect(() => {
    let n = 0;
    const id = setInterval(() => {
      if (live) demo.advance(1000, false); else demo.work();
      if (++n % 10 === 0) demo.save();
      const e = demo.engine.state;
      const active: Record<string, number> = {};
      for (const i of Object.values(e.instances)) if (i.state === 'ACTIVE') active[i.processId] = (active[i.processId] ?? 0) + 1;
      const sum = (c: Record<string, number>) => Object.values(c).reduce((a, b) => a + b, 0);
      const sample: Sample = {
        t: Date.now(), sim: demo.now, active, tasks: Object.keys(e.userTasks).length,
        incidents: Object.values(e.incidents).filter((x) => x.state === 'ACTIVE').length,
        jobsCompleted: { ...e.metrics.jobsCompleted }, jobsFailed: sum(e.metrics.jobsFailed),
        started: sum(e.metrics.instancesStarted), completed: sum(e.metrics.instancesCompleted),
      };
      setSamples((s) => [...s.slice(-179), sample]);
    }, 1000);
    return () => clearInterval(id);
  }, [demo, live]);

  const reset = useCallback(() => { setDemo(Demo.reset()); setSamples([]); }, []);
  return { demo, user, setUser, live, setLive, samples, toast, reset, toasts };
}
