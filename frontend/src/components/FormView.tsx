import { useId, useState, type ReactNode } from 'react';
import type { FormModel } from '../engine/model';
import type { Vars } from '../engine/engine';

/** Renders a Camunda form (the .form JSON deployed with the process) – the components Aegis Flow uses. */
export function FormView({ form, vars, onSubmit, disabled, submitLabel = 'Complete task' }: {
  form: FormModel; vars: Vars; onSubmit: (values: Vars) => void; disabled?: boolean; submitLabel?: string;
}) {
  const [values, setValues] = useState<Vars>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const base = useId();
  const set = (k: string, v: unknown) => { setValues((x) => ({ ...x, [k]: v })); setErrors((e) => ({ ...e, [k]: '' })); };
  const submit = (ev: React.FormEvent) => {
    ev.preventDefault();
    const errs: Record<string, string> = {};
    for (const c of form.components) {
      if (!c.key) continue;
      const v = values[c.key];
      if (c.validate?.required && (v === undefined || v === '' || (Array.isArray(v) && !v.length))) errs[c.key] = `${c.label ?? c.key} is required.`;
      if (c.validate?.maxLength && typeof v === 'string' && v.length > c.validate.maxLength) errs[c.key] = `At most ${c.validate.maxLength} characters.`;
    }
    setErrors(errs);
    if (Object.values(errs).some(Boolean)) return;
    onSubmit(values);
  };
  return (
    <form className="form" onSubmit={submit} noValidate>
      {form.components.map((c) => {
        const id = `${base}-${c.id}`;
        const err = c.key ? errors[c.key] : '';
        const wrapField = (control: ReactNode) => (
          <div className={`field${err ? ' invalid' : ''}`} key={c.id}>
            {control}
            {c.description && <span className="hint" id={`${id}-hint`}>{c.description}</span>}
            {err && <span className="err" role="alert">{err}</span>}
          </div>
        );
        switch (c.type) {
          case 'text':
            return <div className="form-text" key={c.id}>{markdown(template(c.text ?? '', vars))}</div>;
          case 'radio':
            return wrapField(
              <fieldset>
                <legend>{c.label}{c.validate?.required && ' *'}</legend>
                <div className="radio-row">
                  {c.values?.map((o) => (
                    <label key={o.value} className={values[c.key!] === o.value ? 'on' : ''}>
                      <input type="radio" name={id} value={o.value} checked={values[c.key!] === o.value} onChange={() => set(c.key!, o.value)} disabled={disabled} />
                      {o.label}
                    </label>
                  ))}
                </div>
              </fieldset>,
            );
          case 'checklist':
            return wrapField(
              <fieldset>
                <legend>{c.label}</legend>
                {c.values?.map((o) => {
                  const list = (values[c.key!] as string[] | undefined) ?? [];
                  return (
                    <label className="check" key={o.value}>
                      <input type="checkbox" checked={list.includes(o.value)} disabled={disabled}
                        onChange={(ev) => set(c.key!, ev.target.checked ? [...list, o.value] : list.filter((x) => x !== o.value))} />
                      {o.label}
                    </label>
                  );
                })}
              </fieldset>,
            );
          case 'textarea':
          case 'textfield': {
            const Tag = c.type === 'textarea' ? 'textarea' : 'input';
            return wrapField(
              <>
                <label className="label" htmlFor={id}>{c.label}{c.validate?.required && ' *'}</label>
                <Tag id={id} rows={c.type === 'textarea' ? 3 : undefined} value={String(values[c.key!] ?? '')} disabled={disabled}
                  aria-describedby={c.description ? `${id}-hint` : undefined}
                  onChange={(ev: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(c.key!, ev.target.value)} />
              </>,
            );
          }
          default:
            return null;
        }
      })}
      <div className="form-actions start">
        <button className="btn primary" type="submit" disabled={disabled}>{submitLabel}</button>
      </div>
    </form>
  );
}

const template = (text: string, vars: Vars) => text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => String(k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], vars) ?? ''));

/** Headings (###) and **bold**, nothing else. */
function markdown(text: string): ReactNode {
  return text.split(/\n\n+/).map((block, i) => {
    const h = /^###\s+(.*)$/.exec(block);
    const inline = (s: string) => s.split(/(\*\*[^*]+\*\*)/).map((p, j) => (p.startsWith('**') ? <strong key={j}>{p.slice(2, -2)}</strong> : p));
    return h ? <h3 key={i}>{inline(h[1])}</h3> : <p key={i}>{inline(block)}</p>;
  });
}
