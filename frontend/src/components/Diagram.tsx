import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { BpmnElement, ProcessModel } from '../engine/model';

export interface Overlay {
  active?: Record<string, number>;
  incidents?: Record<string, number>;
  done?: Record<string, number>;
  taken?: Record<string, number>;
}

/** Renders a BPMN diagram from its DI (the same layout Camunda Modeler shows), with live tokens on top. */
export function Diagram({ model, overlay = {}, selected, onSelect, initialZoom = 0.8, maxHeight, showCounts = false }: {
  model: ProcessModel; overlay?: Overlay; selected?: string; onSelect?: (id: string) => void; initialZoom?: number; maxHeight?: string; showCounts?: boolean;
}) {
  const box = useMemo(() => bbox(model), [model]);
  const scroller = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(initialZoom);
  const [drag, setDrag] = useState<{ x: number; y: number; l: number; t: number } | null>(null);
  const fit = () => { const w = scroller.current?.clientWidth ?? 1000; setZoom(Math.min(1.2, (w - 8) / box.w)); };
  useEffect(() => { if (initialZoom === 0) fit(); }, [model.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const els = Object.values(model.elements);
  const subs = els.filter((e) => e.kind === 'subProcess');
  const nodes = els.filter((e) => e.kind !== 'subProcess' && e.kind !== 'boundaryEvent');
  const boundaries = els.filter((e) => e.kind === 'boundaryEvent');
  const cls = (e: BpmnElement) => ['el', selected === e.id && 'sel', overlay.incidents?.[e.id] ? 'broken' : overlay.active?.[e.id] ? 'here' : overlay.done?.[e.id] ? 'done' : ''].filter(Boolean).join(' ');

  return (
    <div className="diagram">
      <div className="diagram-tools">
        <button type="button" title="Zoom out" aria-label="Zoom out" onClick={() => setZoom((z) => Math.max(0.3, z - 0.1))}>−</button>
        <button type="button" title="Zoom in" aria-label="Zoom in" onClick={() => setZoom((z) => Math.min(2, z + 0.1))}>+</button>
        <button type="button" title="Fit to width" aria-label="Fit to width" onClick={fit}>⤢</button>
      </div>
      <div
        ref={scroller}
        className={`diagram-scroll${drag ? ' dragging' : ''}`}
        style={maxHeight ? { maxHeight } : undefined}
        onPointerDown={(ev) => { if ((ev.target as Element).closest('.el')) return; const s = scroller.current!; setDrag({ x: ev.clientX, y: ev.clientY, l: s.scrollLeft, t: s.scrollTop }); }}
        onPointerMove={(ev) => { if (!drag) return; const s = scroller.current!; s.scrollLeft = drag.l - (ev.clientX - drag.x); s.scrollTop = drag.t - (ev.clientY - drag.y); }}
        onPointerUp={() => setDrag(null)}
        onPointerLeave={() => setDrag(null)}
      >
        <svg className="bpmn" width={box.w * zoom} height={box.h * zoom} viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`} role="img" aria-label={`BPMN diagram: ${model.name}`}>
          <defs>
            <marker id="arrow" viewBox="0 0 10 10" refX="9.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="#5d6879" /></marker>
            <marker id="arrow-taken" viewBox="0 0 10 10" refX="9.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="#2e7d4f" /></marker>
          </defs>
          {subs.map((s) => s.bounds && (
            <g key={s.id} className={cls(s)} onClick={() => onSelect?.(s.id)}>
              <rect className="sub" x={s.bounds.x} y={s.bounds.y} width={s.bounds.w} height={s.bounds.h} rx={12} />
              <text className="label" x={s.bounds.x + 12} y={s.bounds.y + 20} fontWeight={600}>{s.name}</text>
            </g>
          ))}
          {Object.values(model.flows).map((f) => {
            const taken = !!overlay.taken?.[f.id];
            const pts = f.waypoints.map((p) => `${p.x},${p.y}`).join(' ');
            const src = model.elements[f.source];
            const isDefault = src?.default === f.id;
            const [a, b] = f.waypoints;
            return (
              <g key={f.id}>
                <polyline className={`flow${taken ? ' taken' : ''}`} points={pts} markerEnd={`url(#${taken ? 'arrow-taken' : 'arrow'})`} />
                {isDefault && a && b && <DefaultMark a={a} b={b} />}
                {f.name && f.label && <text className="flow-label" x={f.label.x} y={f.label.y + 11}>{f.name}</text>}
              </g>
            );
          })}
          {nodes.map((e) => e.bounds && (
            <g key={e.id} className={cls(e)} onClick={() => onSelect?.(e.id)} data-element={e.id}>
              <title>{e.name || e.id}</title>
              <Shape e={e} />
              {e.name && !isTask(e) && e.label && <Label text={e.name} x={e.label.x + e.label.w / 2} y={e.label.y + 10} width={e.label.w} />}
            </g>
          ))}
          {boundaries.map((e) => e.bounds && (
            <g key={e.id} className={cls(e)} onClick={() => onSelect?.(e.id)} data-element={e.id}>
              <title>{e.name || e.id}</title>
              <Shape e={e} />
              {e.name && e.label && <text className="label" x={e.bounds.x > e.label.x ? e.label.x + e.label.w : e.label.x} y={e.label.y + 10} fontSize={11} textAnchor={e.bounds.x > e.label.x ? 'end' : 'start'}>{e.name}</text>}
            </g>
          ))}
          {els.map((e) => e.bounds && <Badges key={`b-${e.id}`} e={e} overlay={overlay} showCounts={showCounts} />)}
        </svg>
      </div>
      <div className="diagram-legend" aria-hidden="true">
        <span><i className="lg-token" />waiting here now</span>
        <span><i className="lg-incident" />incident</span>
        <span><i className="lg-path" />path taken</span>
        <span>Drag to move · click an element for details</span>
      </div>
    </div>
  );
}

const isTask = (e: BpmnElement) => ['serviceTask', 'sendTask', 'userTask', 'businessRuleTask', 'callActivity'].includes(e.kind);

function Badges({ e, overlay, showCounts }: { e: BpmnElement; overlay: Overlay; showCounts: boolean }) {
  const b = e.bounds!;
  const out: ReactNode[] = [];
  const n = overlay.active?.[e.id], inc = overlay.incidents?.[e.id], done = overlay.done?.[e.id];
  if (n) out.push(<g key="t" className="badge-token" transform={`translate(${b.x - 2},${b.y + b.h + 2})`}><circle r={10} /><text textAnchor="middle" y={4}>{n}</text></g>);
  if (inc) out.push(<g key="i" className="badge-incident" transform={`translate(${b.x + b.w + 2},${b.y + b.h + 2})`}><circle r={10} /><text textAnchor="middle" y={4}>{inc}</text></g>);
  if (showCounts && done) out.push(<g key="d" className="badge-done" transform={`translate(${b.x + b.w - 2},${b.y - 4})`}><text textAnchor="end">{done}</text></g>);
  return <>{out}</>;
}

function DefaultMark({ a, b }: { a: { x: number; y: number }; b: { x: number; y: number } }) {
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const cx = a.x + ux * 12, cy = a.y + uy * 12;
  return <line x1={cx - 5 * ux + 5 * uy} y1={cy - 5 * uy - 5 * ux} x2={cx + 5 * ux - 5 * uy} y2={cy + 5 * uy + 5 * ux} stroke="#5d6879" strokeWidth={1.4} />;
}

function Label({ text, x, y, width }: { text: string; x: number; y: number; width: number }) {
  const lines = wrap(text, Math.max(10, Math.floor(width / 6.2)));
  return <text className="label" textAnchor="middle" x={x} y={y} fontSize={11.5}>{lines.map((l, i) => <tspan key={i} x={x} dy={i ? 13 : 0}>{l}</tspan>)}</text>;
}

function wrap(text: string, max: number): string[] {
  const out: string[] = []; let cur = '';
  for (const w of text.split(' ')) {
    if ((cur + ' ' + w).trim().length > max && cur) { out.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
  }
  if (cur) out.push(cur);
  return out;
}

function Shape({ e }: { e: BpmnElement }) {
  const b = e.bounds!;
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  if (isTask(e)) {
    const lines = wrap(e.name, 15);
    return (
      <>
        <rect className="shape" x={b.x} y={b.y} width={b.w} height={b.h} rx={10} strokeWidth={e.kind === 'callActivity' ? 3.2 : undefined} />
        <TaskIcon kind={e.kind} x={b.x + 6} y={b.y + 6} />
        <text className="label" textAnchor="middle" x={cx} y={cy - (lines.length - 1) * 7 + 4}>{lines.map((l, i) => <tspan key={i} x={cx} dy={i ? 14 : 0}>{l}</tspan>)}</text>
        {e.kind === 'callActivity' && !e.multiInstance && <g className="icon"><rect x={cx - 7} y={b.y + b.h - 16} width={14} height={14} /><path d={`M${cx - 4} ${b.y + b.h - 9}h8M${cx} ${b.y + b.h - 13}v8`} /></g>}
        {e.multiInstance && <g className="icon"><path d={e.multiInstance.sequential ? `M${cx - 6} ${b.y + b.h - 15}h12M${cx - 6} ${b.y + b.h - 10}h12M${cx - 6} ${b.y + b.h - 5}h12` : `M${cx - 5} ${b.y + b.h - 16}v12M${cx} ${b.y + b.h - 16}v12M${cx + 5} ${b.y + b.h - 16}v12`} strokeWidth={2} /></g>}
      </>
    );
  }
  const r = b.w / 2;
  if (e.kind.endsWith('Gateway')) {
    return (
      <>
        <path className="shape" d={`M${cx} ${b.y}L${b.x + b.w} ${cy}L${cx} ${b.y + b.h}L${b.x} ${cy}Z`} />
        {e.kind === 'exclusiveGateway' && <path className="icon" d={`M${cx - 8} ${cy - 8}l16 16M${cx + 8} ${cy - 8}l-16 16`} strokeWidth={3.5} />}
        {e.kind === 'parallelGateway' && <path className="icon" d={`M${cx} ${cy - 11}v22M${cx - 11} ${cy}h22`} strokeWidth={3.5} />}
        {e.kind === 'eventBasedGateway' && <g className="icon"><circle cx={cx} cy={cy} r={11} /><circle cx={cx} cy={cy} r={8.5} /><path d={pentagon(cx, cy, 5.5)} /></g>}
      </>
    );
  }
  const end = e.kind === 'endEvent';
  const double = e.kind === 'intermediateCatchEvent' || e.kind === 'boundaryEvent';
  const dashed = (e.kind === 'boundaryEvent' || (e.kind === 'startEvent' && !!e.parent)) && !e.interrupting;
  return (
    <>
      <circle className="shape" cx={cx} cy={cy} r={r} strokeWidth={end ? 4 : undefined} strokeDasharray={dashed ? '4 3' : undefined} />
      {double && <circle className="shape" cx={cx} cy={cy} r={r - 3} strokeDasharray={dashed ? '4 3' : undefined} fill="none" />}
      {e.timer && <g className="icon"><circle cx={cx} cy={cy} r={r - 7} /><path d={`M${cx} ${cy - 7}V${cy}l4.5 3`} /><path d={`M${cx} ${cy - 11}v2M${cx + 11} ${cy}h-2M${cx} ${cy + 11}v-2M${cx - 11} ${cy}h2`} /></g>}
      {e.message && <g className="icon"><rect x={cx - 8} y={cy - 5.5} width={16} height={11} /><path d={`M${cx - 8} ${cy - 5.5}l8 6 8-6`} /></g>}
      {e.isError && <path className={`icon${end ? ' fill' : ''}`} d={`M${cx - 7} ${cy + 7}l3.5-12 4 6 4-8.5-2.5 12.5-4-6z`} />}
    </>
  );
}

function pentagon(cx: number, cy: number, r: number) {
  return Array.from({ length: 5 }, (_, i) => { const a = -Math.PI / 2 + (i * 2 * Math.PI) / 5; return `${i ? 'L' : 'M'}${cx + r * Math.cos(a)} ${cy + r * Math.sin(a)}`; }).join('') + 'Z';
}

function TaskIcon({ kind, x, y }: { kind: string; x: number; y: number }) {
  switch (kind) {
    case 'userTask':
      return <g className="icon" transform={`translate(${x},${y})`}><circle cx={8} cy={5} r={3.6} /><path d="M1.5 16c0-4.5 3-6.5 6.5-6.5s6.5 2 6.5 6.5z" /></g>;
    case 'serviceTask':
      return (
        <g className="icon" transform={`translate(${x + 8},${y + 8})`}>
          <circle r={3} />
          <path d={Array.from({ length: 8 }, (_, i) => { const a = (i * Math.PI) / 4; return `M${4.5 * Math.cos(a)} ${4.5 * Math.sin(a)}L${7.5 * Math.cos(a)} ${7.5 * Math.sin(a)}`; }).join('')} strokeWidth={2.2} />
          <circle r={5.2} />
        </g>
      );
    case 'businessRuleTask':
      return <g className="icon" transform={`translate(${x},${y + 1})`}><rect width={16} height={12} /><path d="M0 4h16M5 4v8" /><rect width={16} height={4} className="icon fill" opacity={0.25} /></g>;
    case 'sendTask':
      return <g transform={`translate(${x},${y + 2})`}><rect width={16} height={11} fill="#3a4458" /><path d="M0 0l8 6 8-6" stroke="#fff" fill="none" strokeWidth={1.3} /></g>;
    default:
      return null;
  }
}

function bbox(model: ProcessModel) {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  const add = (x: number, y: number) => { x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y); };
  for (const e of Object.values(model.elements)) {
    if (e.bounds) { add(e.bounds.x, e.bounds.y); add(e.bounds.x + e.bounds.w, e.bounds.y + e.bounds.h); }
    if (e.label) { add(e.label.x, e.label.y); add(e.label.x + e.label.w, e.label.y + e.label.h); }
  }
  for (const f of Object.values(model.flows)) for (const p of f.waypoints) add(p.x, p.y);
  const pad = 24;
  return { x: x1 - pad, y: y1 - pad, w: x2 - x1 + pad * 2, h: y2 - y1 + pad * 2 };
}
