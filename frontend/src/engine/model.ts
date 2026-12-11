/** Reads BPMN 2.0 (with Zeebe extensions) and DMN 1.3 files into plain models the engine and the diagram use. */
import { find, kid, kids, parseXml, type XmlNode } from './xml';

export type ElementKind =
  | 'startEvent' | 'endEvent' | 'intermediateCatchEvent' | 'boundaryEvent'
  | 'serviceTask' | 'sendTask' | 'userTask' | 'businessRuleTask' | 'callActivity' | 'subProcess'
  | 'exclusiveGateway' | 'parallelGateway' | 'eventBasedGateway';

export interface Mapping { source: string; target: string }
export interface BpmnElement {
  id: string;
  kind: ElementKind;
  name: string;
  documentation?: string;
  parent?: string; // event subprocess id
  incoming: string[];
  outgoing: string[];
  default?: string;
  // zeebe extensions
  jobType?: string;
  retries?: string;
  headers?: Record<string, string>;
  inputs: Mapping[];
  outputs: Mapping[];
  assignee?: string;
  candidateGroups?: string;
  formId?: string;
  dueDate?: string;
  decisionId?: string;
  resultVariable?: string;
  calledProcessId?: string;
  multiInstance?: { collection: string; element: string; outputCollection?: string; outputElement?: string; sequential: boolean };
  // events
  timer?: { type: 'timeDuration' | 'timeCycle' | 'timeDate'; value: string };
  message?: { name: string; correlationKey: string };
  errorCode?: string | null; // null = catch-all error
  isError?: boolean;
  attachedTo?: string;
  interrupting: boolean;
  triggeredByEvent?: boolean;
  bounds?: Bounds;
  label?: Bounds;
}
export interface Bounds { x: number; y: number; w: number; h: number }
export interface SequenceFlow { id: string; name: string; source: string; target: string; condition?: string; waypoints: { x: number; y: number }[]; label?: Bounds }
export interface ProcessModel {
  id: string;
  name: string;
  documentation: string;
  elements: Record<string, BpmnElement>;
  flows: Record<string, SequenceFlow>;
  startEvent: string;
  startMessage?: string; // a message start event starts instances when the message is published
  eventSubProcesses: string[];
  boundaries: Record<string, string[]>; // activity id -> boundary event ids
  xml: string;
}

const ELEMENT_KINDS: ElementKind[] = ['startEvent', 'endEvent', 'intermediateCatchEvent', 'boundaryEvent', 'serviceTask', 'sendTask', 'userTask',
  'businessRuleTask', 'callActivity', 'subProcess', 'exclusiveGateway', 'parallelGateway', 'eventBasedGateway'];

export function parseBpmn(xml: string): ProcessModel[] {
  const doc = parseXml(xml);
  const defs = doc.children.find((c) => c.name === 'definitions');
  if (!defs) throw new Error('Not a BPMN file: <definitions> is missing');
  const messages: Record<string, { name: string; correlationKey: string }> = {};
  for (const m of kids(defs, 'message')) {
    messages[m.attrs.id] = { name: m.attrs.name, correlationKey: find(m, 'subscription')[0]?.attrs.correlationKey ?? '' };
  }
  const errors: Record<string, string> = {};
  for (const e of kids(defs, 'error')) errors[e.attrs.id] = e.attrs.errorCode;
  const shapes: Record<string, { b: Bounds; label?: Bounds }> = {};
  const edges: Record<string, { pts: { x: number; y: number }[]; label?: Bounds }> = {};
  const bounds = (n?: XmlNode): Bounds | undefined => n && { x: +n.attrs.x, y: +n.attrs.y, w: +n.attrs.width, h: +n.attrs.height };
  for (const s of find(defs, 'BPMNShape')) shapes[s.attrs.bpmnElement] = { b: bounds(kid(s, 'Bounds'))!, label: bounds(kid(kid(s, 'BPMNLabel'), 'Bounds')) };
  for (const e of find(defs, 'BPMNEdge')) edges[e.attrs.bpmnElement] = { pts: kids(e, 'waypoint').map((w) => ({ x: +w.attrs.x, y: +w.attrs.y })), label: bounds(kid(kid(e, 'BPMNLabel'), 'Bounds')) };

  return kids(defs, 'process').map((proc) => {
    const elements: Record<string, BpmnElement> = {};
    const flows: Record<string, SequenceFlow> = {};
    const readScope = (scope: XmlNode, parent?: string) => {
      for (const n of scope.children) {
        if (n.name === 'sequenceFlow') {
          flows[n.attrs.id] = {
            id: n.attrs.id, name: n.attrs.name ?? '', source: n.attrs.sourceRef, target: n.attrs.targetRef,
            condition: kid(n, 'conditionExpression')?.text.trim() || undefined,
            waypoints: edges[n.attrs.id]?.pts ?? [], label: edges[n.attrs.id]?.label,
          };
          continue;
        }
        if (!ELEMENT_KINDS.includes(n.name as ElementKind)) continue;
        const el = readElement(n, messages, errors);
        el.parent = parent;
        el.bounds = shapes[el.id]?.b; el.label = shapes[el.id]?.label;
        elements[el.id] = el;
        if (n.name === 'subProcess') {
          if (n.attrs.triggeredByEvent !== 'true') throw new Error(`Embedded subprocess '${el.id}' is not supported (only event subprocesses)`);
          readScope(n, el.id);
        }
      }
    };
    readScope(proc);
    for (const f of Object.values(flows)) {
      elements[f.source]?.outgoing.push(f.id);
      elements[f.target]?.incoming.push(f.id);
    }
    const boundaries: Record<string, string[]> = {};
    for (const e of Object.values(elements)) if (e.kind === 'boundaryEvent') (boundaries[e.attachedTo!] ??= []).push(e.id);
    const starts = Object.values(elements).filter((e) => e.kind === 'startEvent' && !e.parent);
    if (starts.length !== 1) throw new Error(`Process '${proc.attrs.id}' must have exactly one start event`);
    return {
      id: proc.attrs.id, name: proc.attrs.name ?? proc.attrs.id, documentation: kid(proc, 'documentation')?.text.trim() ?? '',
      elements, flows, startEvent: starts[0].id, startMessage: starts[0].message?.name, boundaries, xml,
      eventSubProcesses: Object.values(elements).filter((e) => e.kind === 'subProcess').map((e) => e.id),
    };
  });
}

function readElement(n: XmlNode, messages: Record<string, { name: string; correlationKey: string }>, errors: Record<string, string>): BpmnElement {
  const ext = kid(n, 'extensionElements');
  const z = (name: string) => (ext ? find(ext, name)[0] : undefined);
  const el: BpmnElement = {
    id: n.attrs.id, kind: n.name as ElementKind, name: n.attrs.name ?? '', incoming: [], outgoing: [],
    documentation: kid(n, 'documentation')?.text.trim(), default: n.attrs.default,
    inputs: [], outputs: [], interrupting: n.attrs.cancelActivity !== 'false' && n.attrs.isInterrupting !== 'false',
    attachedTo: n.attrs.attachedToRef, triggeredByEvent: n.attrs.triggeredByEvent === 'true',
  };
  const td = z('taskDefinition');
  if (td) { el.jobType = td.attrs.type; el.retries = td.attrs.retries ?? '3'; }
  const hd = z('taskHeaders');
  if (hd) el.headers = Object.fromEntries(kids(hd, 'header').map((h) => [h.attrs.key, h.attrs.value]));
  const io = z('ioMapping');
  if (io) {
    el.inputs = kids(io, 'input').map((m) => ({ source: m.attrs.source, target: m.attrs.target }));
    el.outputs = kids(io, 'output').map((m) => ({ source: m.attrs.source, target: m.attrs.target }));
  }
  const ad = z('assignmentDefinition');
  if (ad) { el.assignee = ad.attrs.assignee; el.candidateGroups = ad.attrs.candidateGroups; }
  el.formId = z('formDefinition')?.attrs.formId;
  el.dueDate = z('taskSchedule')?.attrs.dueDate;
  const cd = z('calledDecision');
  if (cd) { el.decisionId = cd.attrs.decisionId; el.resultVariable = cd.attrs.resultVariable; }
  el.calledProcessId = z('calledElement')?.attrs.processId;
  const mi = kid(n, 'multiInstanceLoopCharacteristics');
  if (mi) {
    const lc = find(mi, 'loopCharacteristics')[0];
    el.multiInstance = {
      collection: lc?.attrs.inputCollection ?? '', element: lc?.attrs.inputElement ?? 'item',
      outputCollection: lc?.attrs.outputCollection, outputElement: lc?.attrs.outputElement, sequential: mi.attrs.isSequential === 'true',
    };
  }
  const timer = kid(n, 'timerEventDefinition');
  if (timer) {
    const t = timer.children[0];
    el.timer = { type: t.name as 'timeDuration', value: t.text.trim() };
  }
  const msg = kid(n, 'messageEventDefinition');
  if (msg) {
    const m = messages[msg.attrs.messageRef];
    if (!m) throw new Error(`Element '${el.id}' references an unknown message`);
    el.message = m;
  }
  const err = kid(n, 'errorEventDefinition');
  if (err) { el.isError = true; el.errorCode = err.attrs.errorRef ? errors[err.attrs.errorRef] ?? null : null; }
  return el;
}

// ------------------------------------------------------------------ DMN
export interface DecisionTable {
  id: string;
  name: string;
  hitPolicy: 'UNIQUE' | 'FIRST' | 'COLLECT' | 'ANY' | 'RULE ORDER';
  inputs: { id: string; label: string; expression: string; type: string }[];
  outputs: { id: string; label: string; name: string; type: string }[];
  rules: { id: string; description: string; inputEntries: string[]; outputEntries: string[] }[];
}

export function parseDmn(xml: string): DecisionTable[] {
  const doc = parseXml(xml);
  const defs = doc.children.find((c) => c.name === 'definitions');
  if (!defs) throw new Error('Not a DMN file');
  return kids(defs, 'decision').map((d) => {
    const t = kid(d, 'decisionTable');
    if (!t) throw new Error(`Decision '${d.attrs.id}' is not a decision table`);
    return {
      id: d.attrs.id, name: d.attrs.name ?? d.attrs.id, hitPolicy: (t.attrs.hitPolicy ?? 'UNIQUE') as DecisionTable['hitPolicy'],
      inputs: kids(t, 'input').map((i) => ({ id: i.attrs.id, label: i.attrs.label ?? '', expression: kid(kid(i, 'inputExpression'), 'text')?.text.trim() ?? '', type: kid(i, 'inputExpression')?.attrs.typeRef ?? '' })),
      outputs: kids(t, 'output').map((o) => ({ id: o.attrs.id, label: o.attrs.label ?? '', name: o.attrs.name, type: o.attrs.typeRef ?? '' })),
      rules: kids(t, 'rule').map((r) => ({
        id: r.attrs.id, description: kid(r, 'description')?.text.trim() ?? '',
        inputEntries: kids(r, 'inputEntry').map((e) => kid(e, 'text')?.text.trim() ?? '-'),
        outputEntries: kids(r, 'outputEntry').map((e) => kid(e, 'text')?.text.trim() ?? ''),
      })),
    };
  });
}

// ------------------------------------------------------------------ forms (Camunda Forms JSON)
export interface FormComponent { type: string; id: string; key?: string; label?: string; text?: string; description?: string; values?: { label: string; value: string }[]; validate?: { required?: boolean; maxLength?: number } }
export interface FormModel { id: string; components: FormComponent[] }
export const parseForm = (json: string): FormModel => JSON.parse(json) as FormModel;
