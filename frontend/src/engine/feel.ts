/**
 * FEEL-lite: the part of FEEL (Friendly Enough Expression Language) the Aegis Flow models use –
 * literals, paths, comparisons, boolean logic, arithmetic, lists, contexts, if/then/else and a set of
 * built-in functions; plus DMN unary tests. Missing variables evaluate to null, as in Camunda 8.
 */
import { parseDateTime, parseDuration, formatDuration } from './time';

export interface FeelDuration { kind: 'duration'; ms: number }
export interface FeelDateTime { kind: 'datetime'; ms: number }
export type FeelValue = null | boolean | number | string | FeelValue[] | FeelDuration | FeelDateTime | { [k: string]: FeelValue };
export type Scope = (name: string) => unknown;

export class FeelError extends Error {}

export const duration = (ms: number): FeelDuration => ({ kind: 'duration', ms });
export const dateTime = (ms: number): FeelDateTime => ({ kind: 'datetime', ms });
export const isDuration = (v: unknown): v is FeelDuration => !!v && typeof v === 'object' && (v as FeelDuration).kind === 'duration';
export const isDateTime = (v: unknown): v is FeelDateTime => !!v && typeof v === 'object' && (v as FeelDateTime).kind === 'datetime';

// ------------------------------------------------------------------ tokenizer
type Tok = { t: 'num' | 'str' | 'name' | 'op' | 'eof'; v: string };
const MULTIWORD = ['date and time', 'string length', 'upper case', 'lower case', 'list contains', 'is defined', 'get or else', 'starts with', 'ends with'];

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const mw = MULTIWORD.find((w) => src.startsWith(w, i) && /^\s*\(/.test(src.slice(i + w.length)));
    if (mw) { out.push({ t: 'name', v: mw }); i += mw.length; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1]) )) {
      const m = /^\d*\.?\d+/.exec(src.slice(i))!;
      out.push({ t: 'num', v: m[0] }); i += m[0].length; continue;
    }
    if (c === '"') {
      let j = i + 1, s = '';
      while (j < src.length && src[j] !== '"') { if (src[j] === '\\') { j++; s += src[j] === 'n' ? '\n' : src[j]; } else s += src[j]; j++; }
      if (j >= src.length) throw new FeelError('Unterminated string');
      out.push({ t: 'str', v: s }); i = j + 1; continue;
    }
    if (/[A-Za-z_?]/.test(c)) {
      const m = /^[A-Za-z_?][\w]*/.exec(src.slice(i))!;
      out.push({ t: 'name', v: m[0] }); i += m[0].length; continue;
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '!=', '..'].includes(two)) { out.push({ t: 'op', v: two }); i += 2; continue; }
    if ('=<>+-*/()[]{},.:'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    throw new FeelError(`Unexpected '${c}'`);
  }
  out.push({ t: 'eof', v: '' });
  return out;
}

// ------------------------------------------------------------------ parser (to closures)
type Fn = (s: Scope) => FeelValue;

class Parser {
  i = 0;
  constructor(private toks: Tok[]) {}
  tok(): Tok { return this.toks[this.i]; }
  is(v: string): boolean { const t = this.toks[this.i]; return (t.t === 'op' || t.t === 'name') && t.v === v; }
  next() { return this.toks[this.i++]; }
  expect(v: string) { if (!this.is(v)) throw new FeelError(`Expected '${v}' but found '${this.toks[this.i].v || 'end'}'`); this.i++; }

  expr(): Fn {
    if (this.is('if')) {
      this.next(); const c = this.expr(); this.expect('then'); const a = this.expr(); this.expect('else'); const b = this.expr();
      return (s) => (c(s) === true ? a(s) : b(s));
    }
    return this.or();
  }
  or(): Fn {
    let l = this.and();
    while (this.is('or')) { this.next(); const a = l, b = this.and(); l = (s) => { const x = a(s), y = b(s); return x === true || y === true ? true : x === false && y === false ? false : null; }; }
    return l;
  }
  and(): Fn {
    let l = this.cmp();
    while (this.is('and')) { this.next(); const a = l, b = this.cmp(); l = (s) => { const x = a(s), y = b(s); return x === false || y === false ? false : x === true && y === true ? true : null; }; }
    return l;
  }
  cmp(): Fn {
    const l = this.add();
    const t = this.tok();
    if (t.t === 'op' && ['=', '!=', '<', '<=', '>', '>='].includes(t.v)) {
      this.next(); const r = this.add();
      return (s) => compare(t.v, l(s), r(s));
    }
    if (this.is('in')) {
      this.next(); const r = this.add();
      return (s) => { const v = l(s), list = r(s); return Array.isArray(list) ? list.some((x) => equal(x, v)) : equal(v, list); };
    }
    return l;
  }
  add(): Fn {
    let l = this.mul();
    for (;;) {
      const t = this.tok();
      if (t.t === 'op' && (t.v === '+' || t.v === '-')) { this.next(); const a = l, b = this.mul(); l = (s) => arith(t.v, a(s), b(s)); } else return l;
    }
  }
  mul(): Fn {
    let l = this.unary();
    for (;;) {
      const t = this.tok();
      if (t.t === 'op' && (t.v === '*' || t.v === '/')) { this.next(); const a = l, b = this.unary(); l = (s) => arith(t.v, a(s), b(s)); } else return l;
    }
  }
  unary(): Fn {
    if (this.is('-')) { this.next(); const a = this.unary(); return (s) => { const v = a(s); return typeof v === 'number' ? -v : isDuration(v) ? duration(-v.ms) : null; }; }
    return this.postfix();
  }
  postfix(): Fn {
    let p = this.primary();
    for (;;) {
      if (this.is('.')) {
        this.next(); const name = this.next().v; const a = p;
        p = (s) => { const v = a(s); return pathOf(v, name); };
      } else if (this.is('[')) {
        this.next(); const idx = this.expr(); this.expect(']'); const a = p;
        p = (s) => { const v = a(s), i = idx(s); if (!Array.isArray(v) || typeof i !== 'number') return null; const k = i > 0 ? i - 1 : v.length + i; return v[k] ?? null; };
      } else return p;
    }
  }
  primary(): Fn {
    const t = this.next();
    if (t.t === 'num') { const n = parseFloat(t.v); return () => n; }
    if (t.t === 'str') { const v = t.v; return () => v; }
    if (t.t === 'op' && t.v === '(') { const e = this.expr(); this.expect(')'); return e; }
    if (t.t === 'op' && t.v === '[') {
      const items: Fn[] = [];
      if (!this.is(']')) { do { items.push(this.expr()); } while (this.is(',') && this.next()); }
      this.expect(']');
      return (s) => items.map((f) => f(s));
    }
    if (t.t === 'op' && t.v === '{') {
      const entries: [string, Fn][] = [];
      if (!this.is('}')) {
        do {
          const k = this.next(); this.expect(':');
          entries.push([k.v, this.expr()]);
        } while (this.is(',') && this.next());
      }
      this.expect('}');
      return (s) => {
        const o: Record<string, FeelValue> = {};
        const inner: Scope = (n) => (n in o ? o[n] : s(n));
        for (const [k, f] of entries) o[k] = f(inner);
        return o;
      };
    }
    if (t.t === 'name') {
      if (t.v === 'true') return () => true;
      if (t.v === 'false') return () => false;
      if (t.v === 'null') return () => null;
      if (this.is('(')) {
        this.next();
        const args: Fn[] = [];
        if (!this.is(')')) { do { args.push(this.expr()); } while (this.is(',') && this.next()); }
        this.expect(')');
        const fn = FUNCTIONS[t.v];
        if (!fn) throw new FeelError(`Unknown function '${t.v}'`);
        if (t.v === 'is defined') { const a = args[0]; return (s) => { try { return a(s) !== null; } catch { return false; } }; }
        return (s) => fn(args.map((a) => a(s)), s);
      }
      const name = t.v;
      return (s) => toFeel(s(name));
    }
    throw new FeelError(`Unexpected '${t.v || 'end of expression'}'`);
  }
}

function pathOf(v: FeelValue, name: string): FeelValue {
  if (Array.isArray(v)) return v.map((x) => pathOf(x, name));
  if (v && typeof v === 'object' && !isDuration(v) && !isDateTime(v)) return (v as Record<string, FeelValue>)[name] ?? null;
  if (isDuration(v) && name === 'days') return Math.floor(v.ms / 86_400_000);
  return null;
}

export function toFeel(v: unknown): FeelValue {
  if (v === undefined) return null;
  return v as FeelValue;
}

export function equal(a: FeelValue, b: FeelValue): boolean {
  if (a === null || b === null) return a === b;
  if (isDuration(a) && isDuration(b)) return a.ms === b.ms;
  if (isDateTime(a) && isDateTime(b)) return a.ms === b.ms;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  if (typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

function compare(op: string, a: FeelValue, b: FeelValue): FeelValue {
  if (op === '=') return equal(a, b);
  if (op === '!=') return !equal(a, b);
  const num = (v: FeelValue) => (typeof v === 'number' ? v : isDuration(v) || isDateTime(v) ? v.ms : typeof v === 'string' ? v : null);
  const x = num(a), y = num(b);
  if (x === null || y === null || typeof x !== typeof y) return null;
  switch (op) { case '<': return x < y; case '<=': return x <= y; case '>': return x > y; default: return x >= y; }
}

function arith(op: string, a: FeelValue, b: FeelValue): FeelValue {
  if (a === null || b === null) return null;
  if (typeof a === 'number' && typeof b === 'number') {
    switch (op) { case '+': return a + b; case '-': return a - b; case '*': return a * b; default: return b === 0 ? null : a / b; }
  }
  if (op === '+' && typeof a === 'string' && typeof b === 'string') return a + b;
  if (isDateTime(a) && isDuration(b)) return op === '+' ? dateTime(a.ms + b.ms) : op === '-' ? dateTime(a.ms - b.ms) : null;
  if (isDuration(a) && isDateTime(b) && op === '+') return dateTime(a.ms + b.ms);
  if (isDuration(a) && isDuration(b)) return op === '+' ? duration(a.ms + b.ms) : op === '-' ? duration(a.ms - b.ms) : null;
  if (isDuration(a) && typeof b === 'number') return op === '*' ? duration(a.ms * b) : op === '/' ? duration(a.ms / b) : null;
  if (isDateTime(a) && isDateTime(b) && op === '-') return duration(a.ms - b.ms);
  return null;
}

const NOW = '__now';
const nums = (l: FeelValue[]) => (Array.isArray(l[0]) ? (l[0] as FeelValue[]) : l).filter((x): x is number => typeof x === 'number');

const FUNCTIONS: Record<string, (a: FeelValue[], s: Scope) => FeelValue> = {
  not: ([v]) => (v === true ? false : v === false ? true : null),
  string: ([v]) => (v === null ? null : typeof v === 'string' ? v : isDuration(v) ? formatDuration(v.ms) : isDateTime(v) ? new Date(v.ms).toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v)),
  number: ([v]) => (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : typeof v === 'number' ? v : null),
  duration: ([v]) => { if (typeof v !== 'string') return null; try { return duration(parseDuration(v)); } catch { return null; } },
  'date and time': ([v]) => { if (isDateTime(v)) return v; if (typeof v !== 'string') return null; try { return dateTime(parseDateTime(v)); } catch { return null; } },
  now: (_, s) => dateTime(Number(s(NOW) ?? Date.now())),
  min: (l) => { const n = nums(l); return n.length ? Math.min(...n) : null; },
  max: (l) => { const n = nums(l); return n.length ? Math.max(...n) : null; },
  sum: (l) => nums(l).reduce((a, b) => a + b, 0),
  count: ([l]) => (Array.isArray(l) ? l.length : null),
  'list contains': ([l, v]) => (Array.isArray(l) ? l.some((x) => equal(x, v)) : null),
  contains: ([s, v]) => (typeof s === 'string' && typeof v === 'string' ? s.includes(v) : null),
  'starts with': ([s, v]) => (typeof s === 'string' && typeof v === 'string' ? s.startsWith(v) : null),
  'ends with': ([s, v]) => (typeof s === 'string' && typeof v === 'string' ? s.endsWith(v) : null),
  'string length': ([s]) => (typeof s === 'string' ? s.length : null),
  'upper case': ([s]) => (typeof s === 'string' ? s.toUpperCase() : null),
  'lower case': ([s]) => (typeof s === 'string' ? s.toLowerCase() : null),
  append: ([l, ...items]) => (Array.isArray(l) ? [...l, ...items] : null),
  'get or else': ([v, d]) => (v === null ? d : v),
  'is defined': ([v]) => v !== null,
  abs: ([v]) => (typeof v === 'number' ? Math.abs(v) : null),
  floor: ([v]) => (typeof v === 'number' ? Math.floor(v) : null),
};

const cache = new Map<string, Fn>();
export function compile(expression: string): Fn {
  let f = cache.get(expression);
  if (!f) {
    const p = new Parser(tokenize(expression));
    f = p.expr();
    if (p.tok().t !== 'eof') throw new FeelError(`Unexpected '${p.tok().v}'`);
    cache.set(expression, f);
  }
  return f;
}

/** Evaluates a FEEL expression. A leading '=' (as in Zeebe attributes) is optional. */
export function evaluate(expression: string, vars: Scope | Record<string, unknown>, now?: number): FeelValue {
  const src = expression.trim().replace(/^=/, '');
  const base: Scope = typeof vars === 'function' ? vars : (n) => (vars as Record<string, unknown>)[n];
  const scope: Scope = now === undefined ? base : (n) => (n === NOW ? now : base(n));
  return compile(src)(scope);
}

/** Zeebe attributes: '=expr' is an expression, anything else a static string. */
export function attribute(value: string | undefined, vars: Scope | Record<string, unknown>, now?: number): FeelValue {
  if (value === undefined) return null;
  return value.trim().startsWith('=') ? evaluate(value, vars, now) : value;
}

// ------------------------------------------------------------------ DMN unary tests
export function unaryTest(test: string, input: FeelValue, vars: Scope | Record<string, unknown> = {}): boolean {
  const t = test.trim();
  if (t === '' || t === '-') return true;
  const parts = splitTop(t);
  if (parts.length > 1) return parts.some((p) => unaryTest(p, input, vars));
  const neg = /^not\s*\((.*)\)$/s.exec(t);
  if (neg) return !unaryTest(neg[1], input, vars);
  const range = /^([[\]()])(.+)\.\.(.+)([[\]()])$/.exec(t);
  if (range) {
    const lo = evaluate(range[2], vars), hi = evaluate(range[3], vars);
    const okLo = compare(range[1] === '[' ? '>=' : '>', input, lo) === true;
    const okHi = compare(range[4] === ']' ? '<=' : '<', input, hi) === true;
    return okLo && okHi;
  }
  const cmp = /^(<=|>=|<|>|!=)\s*(.+)$/.exec(t);
  if (cmp) return compare(cmp[1], input, evaluate(cmp[2], vars)) === true;
  const sub: Scope = (n) => (n === '?' ? input : typeof vars === 'function' ? vars(n) : (vars as Record<string, unknown>)[n]);
  const v = evaluate(t, sub);
  return typeof v === 'boolean' && /\?/.test(t) ? v : equal(input, v);
}

function splitTop(s: string): string[] {
  const out: string[] = []; let depth = 0, str = false, cur = '';
  for (const c of s) {
    if (c === '"') str = !str;
    if (!str && '([{'.includes(c)) depth++;
    if (!str && ')]}'.includes(c)) depth--;
    if (c === ',' && depth === 0 && !str) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

/** Plain JS for variables: durations and date-times become ISO strings. */
export function toPlain(v: FeelValue): unknown {
  if (isDuration(v)) return formatDuration(v.ms);
  if (isDateTime(v)) return new Date(v.ms).toISOString();
  if (Array.isArray(v)) return v.map(toPlain);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toPlain(x as FeelValue)]));
  return v;
}
