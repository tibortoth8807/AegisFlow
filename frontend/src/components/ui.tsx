import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from 'react';
import type { RequestStatus } from '../demo/service';

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactElement<Record<string, unknown>> }) {
  const id = useId();
  const described = [hint && `${id}-hint`, error && `${id}-err`].filter(Boolean).join(' ') || undefined;
  return (
    <div className={`field${error ? ' invalid' : ''}`}>
      <label className="label" htmlFor={id}>{label}</label>
      {isValidElement(children) ? cloneElement(children, { id, 'aria-describedby': described, 'aria-invalid': error ? true : undefined }) : children}
      {hint && <span className="hint" id={`${id}-hint`}>{hint}</span>}
      {error && <span className="err" id={`${id}-err`}>{error}</span>}
    </div>
  );
}

const TONE: Record<RequestStatus['tone'], string> = { wait: 's-wait', ok: 's-good', bad: 's-bad', off: 's-quiet', alert: 's-warn' };
export const StatusChip = ({ status }: { status: RequestStatus }) => <span className={`status ${TONE[status.tone]}`}>{status.label}</span>;

export const fmt = (t: number | string | undefined) => (t === undefined ? '—' : new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }));
export const fmtDate = (t: number | string | undefined) => (t === undefined ? '—' : new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }));
export function ago(now: number, t: number) {
  const m = Math.round((now - t) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

export const Empty = ({ title, children }: { title: string; children?: ReactNode }) => <div className="empty"><strong>{title}</strong>{children && <p>{children}</p>}</div>;

export function Toasts({ items }: { items: { id: number; text: string; kind: string }[] }) {
  return <div className="toasts" role="status" aria-live="polite">{items.map((t) => <div key={t.id} className={`toast${t.kind === 'error' ? ' error' : ''}`}>{t.text}</div>)}</div>;
}
