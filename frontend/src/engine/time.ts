/** ISO 8601 durations, repeating intervals and date-times, as used in BPMN timers. */
const DAY = 86_400_000;

export function parseDuration(s: string): number {
  const m = /^(-)?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s.trim());
  if (!m || s.trim() === 'P' || s.trim().endsWith('T')) throw new Error(`Invalid duration '${s}'`);
  const n = (i: number) => (m[i] ? parseFloat(m[i]) : 0);
  const ms = n(2) * 365 * DAY + n(3) * 30 * DAY + n(4) * 7 * DAY + n(5) * DAY + n(6) * 3_600_000 + n(7) * 60_000 + n(8) * 1000;
  return m[1] ? -ms : ms;
}

export function formatDuration(ms: number): string {
  const neg = ms < 0; ms = Math.abs(ms);
  const d = Math.floor(ms / DAY), h = Math.floor((ms % DAY) / 3_600_000), mi = Math.floor((ms % 3_600_000) / 60_000), s = Math.round((ms % 60_000) / 1000);
  const t = (h ? `${h}H` : '') + (mi ? `${mi}M` : '') + (s ? `${s}S` : '');
  const body = `${d ? `${d}D` : ''}${t ? `T${t}` : ''}`;
  return `${neg ? '-' : ''}P${body || 'T0S'}`;
}

/** R3/PT10M or R/P1D (unbounded). Returns repetitions (-1 = unbounded) and the interval. */
export function parseCycle(s: string): { repetitions: number; interval: number } {
  const m = /^R(\d*)\/(P.+)$/.exec(s.trim());
  if (!m) return { repetitions: 1, interval: parseDuration(s) };
  return { repetitions: m[1] === '' ? -1 : parseInt(m[1], 10), interval: parseDuration(m[2]) };
}

export function parseDateTime(s: string): number {
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`Invalid date-time '${s}'`);
  return t;
}
