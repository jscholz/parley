/**
 * @fileoverview Settings › Usage — tokens (and cost, where there is one)
 * over a period, from `GET /api/parley/usage?days=N`: a headline number, a
 * bar per day stacked by kind, totals, and a line per model. Same screen as
 * the native app's Usage. On a flat-rate subscription every cost is zero, so
 * the Tokens/Cost switch and the cost rows are left out rather than show $0.
 *
 * The chart is plain SVG (usageModel.layoutChart does the geometry). Colours
 * are the `--usage-*` tokens in app.css, picked per theme and checked for
 * colour-blind separation between neighbouring segments.
 */
import { choiceRow, el, fact, getAdapter, group, note, onShown } from './insightsUi.ts';
import {
  PERIODS, SERIES, type UsageDay, type UsageReport, cacheHitRate, compact, dollars, fillDays, hasCost, labelDays,
  layoutChart, parseDay, percent, processed, share,
} from './usageModel.ts';

const PERIOD_KEY = 'parley.usage.days';
const SVG = 'http://www.w3.org/2000/svg';
const PLOT_HEIGHT = 180;
const AXIS_WIDTH = 44;
const LABEL_HEIGHT = 20;

let days = readPeriod();
let mode: 'tokens' | 'cost' = 'tokens';
let report: UsageReport | null = null;
let loadedAt = 0;
let request = 0;

function readPeriod(): number {
  try {
    const saved = Number(localStorage.getItem(PERIOD_KEY));
    return PERIODS.some((p) => p.value === saved) ? saved : 30;
  } catch { return 30; }
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function dayLabel(day: string, long = false): string {
  const date = parseDay(day);
  if (!date) return day;
  return date.toLocaleDateString(undefined, long ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short' });
}

/** A bar whose top corners are rounded and whose foot is square on the baseline. */
function topRounded(x: number, y: number, w: number, h: number): string {
  const r = Math.min(3, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function renderChart(host: HTMLElement, filled: UsageDay[]) {
  host.innerHTML = '';
  const width = Math.max(240, Math.floor(host.clientWidth || 560));
  const plotWidth = width - AXIS_WIDTH;
  const chart = layoutChart(filled, mode, plotWidth, PLOT_HEIGHT);
  const fmt = (v: number) => (mode === 'cost' ? dollars(v) : compact(v));
  const root = svg('svg', { class: 'usage-chart', width, height: PLOT_HEIGHT + LABEL_HEIGHT + 8, viewBox: `0 -8 ${width} ${PLOT_HEIGHT + LABEL_HEIGHT + 8}`, role: 'img' });
  root.setAttribute('aria-label', `${mode === 'cost' ? 'Estimated cost' : 'Tokens'} per day, last ${filled.length} days`);

  for (const tick of chart.ticks) {
    root.appendChild(svg('line', { class: tick.value === 0 ? 'usage-base' : 'usage-grid', x1: 0, x2: plotWidth, y1: tick.y, y2: tick.y }));
    const label = svg('text', { class: 'usage-axis', x: plotWidth + 6, y: tick.y + 4 });
    label.textContent = fmt(tick.value);
    root.appendChild(label);
  }
  const hover = svg('rect', { class: 'usage-hover', x: 0, y: 0, width: chart.band, height: PLOT_HEIGHT, visibility: 'hidden' });
  root.appendChild(hover);
  for (const bar of chart.bars) {
    const g = svg('g', { class: 'usage-bar' });
    g.dataset.day = bar.day;
    bar.segments.forEach((seg, i) => {
      const top = i === bar.segments.length - 1;
      const shape = top
        ? svg('path', { d: topRounded(bar.x, seg.y, bar.width, seg.height) })
        : svg('rect', { x: bar.x, y: seg.y, width: bar.width, height: seg.height });
      shape.setAttribute('class', `usage-seg usage-seg-${seg.key}`);
      g.appendChild(shape);
    });
    root.appendChild(g);
  }
  for (const i of labelDays(filled.length, Math.max(2, Math.min(6, Math.floor(plotWidth / 64))))) {
    const x = Math.min(plotWidth - 18, Math.max(18, (i + 0.5) * chart.band));
    const label = svg('text', { class: 'usage-axis usage-axis-x', x, y: PLOT_HEIGHT + 15, 'text-anchor': 'middle' });
    label.textContent = dayLabel(filled[i].day);
    root.appendChild(label);
  }
  host.appendChild(root);

  // Hover / touch: one tooltip for the day under the pointer, wherever in its column.
  const tip = el('div', 'usage-tip');
  tip.dataset.role = 'usage-tip';
  tip.hidden = true;
  host.appendChild(tip);
  const showDay = (index: number) => {
    const d = filled[index];
    if (!d) return;
    hover.setAttribute('x', String(index * chart.band));
    hover.setAttribute('visibility', 'visible');
    tip.innerHTML = '';
    tip.appendChild(el('div', 'usage-tip-day', dayLabel(d.day, true)));
    const line = (cls: string, label: string, value: string) => {
      const row = el('div', 'usage-tip-row');
      row.appendChild(el('span', `usage-key ${cls}`));
      row.appendChild(el('span', 'usage-tip-label', label));
      row.appendChild(el('span', 'usage-tip-value', value));
      tip.appendChild(row);
    };
    if (mode === 'cost') line('usage-key-cost', 'Estimated cost', dollars(d.estimated_cost || d.actual_cost || 0));
    else for (const s of SERIES) line(`usage-key-${s.key}`, s.label, compact(d[s.key]));
    tip.appendChild(el('div', 'usage-tip-foot', `${d.sessions} session${d.sessions === 1 ? '' : 's'}`));
    tip.hidden = false;
    // Beside the day's column, on whichever side has room — never on top of the bar it describes.
    const left = index * chart.band;
    const right = left + chart.band;
    const beside = right + 8 + tip.offsetWidth <= width ? right + 8 : left - 8 - tip.offsetWidth;
    tip.style.left = `${Math.max(0, Math.min(width - tip.offsetWidth, beside))}px`;
  };
  const hide = () => { tip.hidden = true; hover.setAttribute('visibility', 'hidden'); };
  root.addEventListener('pointermove', (e) => {
    const x = e.clientX - root.getBoundingClientRect().left;
    if (x < 0 || x > plotWidth) { hide(); return; }
    showDay(Math.min(filled.length - 1, Math.floor(x / chart.band)));
  });
  root.addEventListener('pointerdown', (e) => {
    const x = e.clientX - root.getBoundingClientRect().left;
    if (x >= 0 && x <= plotWidth) showDay(Math.min(filled.length - 1, Math.floor(x / chart.band)));
  });
  root.addEventListener('pointerleave', hide);
}

function legend(): HTMLElement {
  const row = el('div', 'usage-legend');
  const item = (cls: string, label: string) => {
    const i = el('span', 'usage-legend-item');
    i.appendChild(el('span', `usage-key ${cls}`));
    i.appendChild(document.createTextNode(label));
    row.appendChild(i);
  };
  if (mode === 'cost') item('usage-key-cost', 'Estimated cost');
  else for (const s of SERIES) item(`usage-key-${s.key}`, s.label);
  return row;
}

function dailyTable(filled: UsageDay[], cost: boolean): HTMLElement {
  const details = document.createElement('details');
  details.className = 'usage-days';
  const summary = document.createElement('summary');
  summary.textContent = 'Day by day';
  details.appendChild(summary);
  const table = el('table', 'usage-table');
  const head = el('tr');
  for (const h of ['Day', 'Input', 'Cache read', 'Output', ...(cost ? ['Cost'] : []), 'Sessions']) head.appendChild(el('th', undefined, h));
  table.appendChild(head);
  for (const d of [...filled].reverse()) {
    const tr = el('tr');
    const cells = [dayLabel(d.day), compact(d.input_tokens), compact(d.cache_read_tokens), compact(d.output_tokens),
      ...(cost ? [dollars(d.estimated_cost)] : []), String(d.sessions)];
    for (const c of cells) tr.appendChild(el('td', undefined, c));
    table.appendChild(tr);
  }
  details.appendChild(table);
  return details;
}

function render(host: HTMLElement) {
  host.innerHTML = '';
  host.dataset.days = String(days);
  host.appendChild(choiceRow('segmented', 'usage-period', PERIODS.map((p) => ({ value: p.value, label: p.label })), days, (value) => {
    days = value;
    try { localStorage.setItem(PERIOD_KEY, String(days)); } catch { /* private mode */ }
    void load(true);
  }));
  const body = el('div', 'usage-body');
  body.dataset.role = 'usage-body';
  host.appendChild(body);
  if (!report) { note(body, 'Loading usage…'); return; }
  const r = report;
  body.dataset.period = String(r.period_days);
  const cost = hasCost(r);
  if (!cost) mode = 'tokens';

  const head = el('div', 'usage-head');
  const headline = el('div', 'usage-headline');
  headline.appendChild(el('div', 'usage-headline-label', mode === 'cost' ? 'Estimated cost' : 'Processed tokens'));
  const big = el('div', 'usage-headline-num', mode === 'cost' ? dollars(r.totals.estimated_cost) : Math.round(processed(r.totals)).toLocaleString());
  big.dataset.role = 'usage-headline';
  headline.appendChild(big);
  const sessions = Math.round(r.totals.sessions || 0);
  headline.appendChild(el('div', 'usage-headline-sub', `Across ${sessions.toLocaleString()} session${sessions === 1 ? '' : 's'}.`));
  head.appendChild(headline);
  if (cost) {
    head.appendChild(choiceRow('segmented', 'usage-mode', [{ value: 'tokens', label: 'Tokens' }, { value: 'cost', label: 'Cost' }], mode,
      (value) => { mode = value as 'tokens' | 'cost'; render(host); }));
  }
  body.appendChild(head);

  const filled = fillDays(r.daily, r.period_days);
  body.appendChild(legend());
  const chartHost = el('div', 'usage-chart-host');
  chartHost.dataset.role = 'usage-chart';
  body.appendChild(chartHost);
  renderChart(chartHost, filled);
  // Redraw at the new width when the panel or the window is resized.
  if (typeof ResizeObserver !== 'undefined') {
    let lastWidth = chartHost.clientWidth;
    new ResizeObserver(() => {
      if (!chartHost.isConnected || Math.abs(chartHost.clientWidth - lastWidth) < 2) return;
      lastWidth = chartHost.clientWidth;
      if (lastWidth > 0) renderChart(chartHost, filled);
    }).observe(chartHost);
  }
  body.appendChild(dailyTable(filled, cost));

  const totals = group(body, 'Totals');
  fact(totals, 'Processed tokens', compact(processed(r.totals)));
  fact(totals, 'Input (uncached)', compact(r.totals.input_tokens));
  fact(totals, 'Output', compact(r.totals.output_tokens));
  fact(totals, 'Cached input', compact(r.totals.cache_read_tokens));
  fact(totals, 'Cache hit rate', percent(cacheHitRate(r.totals)), 'cache-hit-rate');
  fact(totals, 'Model calls', compact(r.totals.api_calls || 0));
  if (cost) fact(totals, 'Estimated cost', dollars(r.totals.estimated_cost), 'total-cost');

  if (r.by_model.length) {
    const models = group(body, 'By model');
    const sorted = [...r.by_model].sort((a, b) => processed(b) - processed(a));
    for (const m of sorted) {
      const part = share(m, r.totals);
      const row = el('div', 'ins-row usage-model');
      row.dataset.model = m.model;
      const text = el('span', 'ins-row-text');
      text.appendChild(el('span', 'ins-row-title', m.model));
      const s = Math.round(m.sessions || 0);
      text.appendChild(el('span', 'ins-row-sub', [m.provider, `${percent(part)} of tokens`, compact(processed(m)),
        `${s} session${s === 1 ? '' : 's'}`, ...(cost ? [dollars(m.estimated_cost)] : [])].filter(Boolean).join(' · ')));
      const meter = el('span', 'usage-share');
      const fill = el('span', 'usage-share-fill');
      fill.style.width = `${Math.max(part > 0 ? 1 : 0, Math.min(100, part * 100))}%`;
      meter.appendChild(fill);
      text.appendChild(meter);
      row.appendChild(text);
      models.appendChild(row);
    }
  }
}

/** Fetch + render. `force` when the period changed; otherwise at most every 30 s. */
export async function load(force = false): Promise<void> {
  const host = document.getElementById('usage-host');
  if (!host) return;
  if (!force && report && report.period_days === days && Date.now() - loadedAt < 30_000) return;
  const mine = ++request;
  if (!report || report.period_days !== days) {
    // Keep the old numbers on screen, dimmed, while the new period loads.
    if (report) { render(host); host.querySelector('[data-role="usage-body"]')?.classList.add('usage-stale'); }
  }
  try {
    const adapter = await getAdapter();
    const fresh = await adapter.getUsage(days);
    if (mine !== request) return;
    loadedAt = Date.now();
    if (fresh === null) { report = null; host.innerHTML = ''; note(host, 'This agent does not report usage.'); return; }
    report = fresh as UsageReport;
    render(host);
  } catch (e: any) {
    if (mine !== request) return;
    render(host);
    const body = host.querySelector<HTMLElement>('[data-role="usage-body"]');
    if (body) { body.innerHTML = ''; note(body, `Couldn't load usage: ${e?.message ?? e}`, 'usage-error'); }
    report = null;
  }
}

export function init(): void {
  const host = document.getElementById('usage-host');
  if (host) onShown(host, () => void load());
}
