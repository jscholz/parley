/**
 * @fileoverview Pure helpers for Settings › Usage (no DOM): the numbers the
 * screen shows and the geometry of its chart. Shapes follow
 * `GET /api/parley/usage` (backends/hermes/plugin/parley_route_insights.py);
 * the arithmetic matches the native app's Usage screen.
 */

export interface UsageCounts {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  estimated_cost: number;
  actual_cost?: number;
  sessions: number;
  api_calls?: number;
}
export interface UsageDay extends UsageCounts { day: string }
export interface UsageModel extends UsageCounts { model: string; provider: string }
export interface UsageReport { period_days: number; daily: UsageDay[]; by_model: UsageModel[]; totals: UsageCounts }

export const PERIODS = [
  { value: 1, label: '24 hours' }, { value: 7, label: '7 days' }, { value: 30, label: '30 days' }, { value: 90, label: '90 days' },
] as const;

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Tokens the model processed fresh: input plus output, not what it read back from its cache. */
export function processed(c: Partial<UsageCounts>): number {
  return n(c.input_tokens) + n(c.output_tokens);
}

/** Share of all input that came from the cache. */
export function cacheHitRate(c: Partial<UsageCounts>): number {
  const all = n(c.input_tokens) + n(c.cache_read_tokens);
  return all > 0 ? n(c.cache_read_tokens) / all : 0;
}

/** False on a flat-rate subscription: every cost in the report is zero, so there is nothing to show. */
export function hasCost(report: UsageReport): boolean {
  const any = (c: Partial<UsageCounts>) => n(c.estimated_cost) > 0 || n(c.actual_cost) > 0;
  return any(report.totals) || report.daily.some(any) || report.by_model.some(any);
}

/** 55,307,936 → "55.3M"; 9,812 → "9.8k". */
export function compact(value: number): string {
  const v = n(value);
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e4) return `${(v / 1e3).toFixed(0)}k`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(Math.round(v));
}

export function percent(fraction: number): string {
  return `${Math.round(n(fraction) * 100)}%`;
}

export function dollars(value: number): string {
  const v = n(value);
  return `$${v >= 100 ? v.toFixed(0) : v.toFixed(2)}`;
}

/** One model's share of the processed tokens. */
export function share(model: Partial<UsageCounts>, totals: Partial<UsageCounts>): number {
  const all = processed(totals);
  return all > 0 ? processed(model) / all : 0;
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Parse "YYYY-MM-DD" as a local date (new Date(str) would read it as UTC). */
export function parseDay(day: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

const EMPTY = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, estimated_cost: 0, actual_cost: 0, sessions: 0, api_calls: 0 };

/** One entry per calendar day of the period, oldest first, zeros where nothing ran — so a bar's
 *  position says which day it is and a quiet day shows as a gap, not a missing column. */
export function fillDays(daily: UsageDay[], periodDays: number, today: Date = new Date()): UsageDay[] {
  const byDay = new Map(daily.map((d) => [d.day, d]));
  let start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - Math.max(1, periodDays) + 1);
  let end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  for (const d of daily) {
    const date = parseDay(d.day);
    if (!date) continue;
    if (date < start) start = date;
    if (date > end) end = date;
  }
  const out: UsageDay[] = [];
  for (let d = start; d <= end && out.length < 400; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    const key = dayKey(d);
    out.push(byDay.get(key) ?? { day: key, ...EMPTY });
  }
  return out;
}

/** A round axis ceiling at or above `max` and the gridline values under it (zero first). */
export function axis(max: number, lines = 4): { top: number; ticks: number[] } {
  if (!(max > 0)) return { top: 1, ticks: [0, 1] };
  const rough = max / lines;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= rough) ?? 10 * magnitude;
  const count = Math.ceil(max / step - 1e-9);
  const ticks = Array.from({ length: count + 1 }, (_, i) => Number((i * step).toPrecision(12)));
  return { top: ticks[ticks.length - 1], ticks };
}

/** The stack, bottom to top. Cached input sits between the two fresh kinds: both inputs together,
 *  and the neighbouring colours stay apart for colour-blind readers (palette checked that way). */
export const SERIES = [
  { key: 'input_tokens', label: 'Input' },
  { key: 'cache_read_tokens', label: 'Cache read' },
  { key: 'output_tokens', label: 'Output' },
] as const;
export type SeriesKey = typeof SERIES[number]['key'];

export interface Segment { key: SeriesKey | 'cost'; value: number; y: number; height: number }
export interface Bar { day: string; x: number; width: number; total: number; segments: Segment[] }
export interface Chart { bars: Bar[]; top: number; ticks: { value: number; y: number }[]; band: number }

/** Bar geometry for a plot `width`×`height` px with its origin at the top-left. */
export function layoutChart(days: UsageDay[], mode: 'tokens' | 'cost', width: number, height: number): Chart {
  const values = (d: UsageDay): Array<{ key: Segment['key']; value: number }> => (mode === 'cost'
    ? [{ key: 'cost', value: n(d.estimated_cost) || n(d.actual_cost) }]
    : SERIES.map((s) => ({ key: s.key, value: n(d[s.key]) })));
  const totals = days.map((d) => values(d).reduce((sum, v) => sum + v.value, 0));
  const { top, ticks } = axis(Math.max(0, ...totals));
  const band = days.length ? width / days.length : width;
  const barWidth = Math.max(1, Math.min(28, band >= 8 ? band - Math.max(2, band * 0.3) : band - 1));
  const gap = barWidth >= 4 ? 2 : 0;
  const bars = days.map((d, i) => {
    let base = height;
    const segments: Segment[] = [];
    for (const v of values(d)) {
      if (!(v.value > 0)) continue;
      const full = (v.value / top) * height;
      const h = Math.max(1, full - (segments.length ? gap : 0));
      const y = base - full;
      segments.push({ key: v.key, value: v.value, y, height: Math.min(h, base - y) });
      base = y;
    }
    return { day: d.day, x: i * band + (band - barWidth) / 2, width: barWidth, total: totals[i], segments };
  });
  return { bars, top, band, ticks: ticks.map((value) => ({ value, y: height - (value / top) * height })) };
}

/** Which days get a label under the axis: about `want` of them, evenly spread, always the last. */
export function labelDays(count: number, want: number): number[] {
  if (count <= 0) return [];
  if (count <= want) return Array.from({ length: count }, (_, i) => i);
  const step = Math.ceil(count / want);
  const out: number[] = [];
  for (let i = count - 1; i >= 0; i -= step) out.unshift(i);
  return out;
}
