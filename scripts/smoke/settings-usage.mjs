// Settings › Usage (2026-12-14) — tokens over a period, from
// /api/parley/usage?days=N.
//
//   1. Opens on 30 days: headline = input + output with thousands
//      separators and "Across N sessions."; one chart column per calendar
//      day of the period (quiet days are gaps, not missing columns); totals
//      with the cache hit rate = cache read / (input + cache read); models
//      by share of tokens.
//   2. Every cost in the report is 0 (a subscription): no Tokens/Cost
//      switch and no cost row — not a "$0.00".
//   3. Picking 7 days requests days=7 and redraws from that report; the
//      choice is remembered for the next visit.
//   4. With a report that has costs, the Tokens/Cost switch appears and
//      Cost turns the headline and the chart to dollars.
import { waitForReady, pollUntil, assert, shot } from './lib.mjs';
import { openSection, toSectionTop, usageReport } from './fixtures/insights.mjs';

export const NAME = 'settings-usage';
export const DESCRIPTION = 'Settings › Usage: period switch refetches and redraws; headline, stacked daily bars, cache hit rate, models; Tokens/Cost hidden when every cost is 0';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

let withCost = false;
export function MOCK_SETUP(mock) {
  withCost = false;
  mock.setUsage((days) => usageReport(days, { cost: withCost }));
}

const state = () => {
  const host = document.getElementById('usage-host');
  const body = host?.querySelector('[data-role="usage-body"]');
  if (!body || body.classList.contains('usage-stale') || !body.querySelector('.usage-chart')) return null;
  const fact = (label) => [...body.querySelectorAll('.ins-fact')].find((f) => f.querySelector('.ins-fact-label')?.textContent === label)?.querySelector('.ins-fact-value')?.textContent ?? null;
  const chart = body.querySelector('.usage-chart');
  return {
    period: body.dataset.period,
    active: host.querySelector('[data-role="usage-period"] .active')?.dataset.value,
    label: body.querySelector('.usage-headline-label')?.textContent,
    headline: body.querySelector('[data-role="usage-headline"]')?.textContent,
    sub: body.querySelector('.usage-headline-sub')?.textContent,
    columns: chart.querySelectorAll('.usage-bar').length,
    drawn: chart.querySelectorAll('.usage-bar:not(:empty)').length,
    kinds: [...new Set([...chart.querySelectorAll('.usage-seg')].map((s) => s.getAttribute('class').replace('usage-seg usage-seg-', '')))].join(),
    legend: [...body.querySelectorAll('.usage-legend-item')].map((i) => i.textContent).join('|'),
    modeSwitch: !!host.querySelector('[data-role="usage-mode"]'),
    hitRate: fact('Cache hit rate'), processed: fact('Processed tokens'), cost: fact('Estimated cost'),
    models: [...body.querySelectorAll('.usage-model')].map((m) => `${m.dataset.model}: ${m.querySelector('.ins-row-sub')?.textContent}`),
    overflow: chart.getBoundingClientRect().right > host.getBoundingClientRect().right + 1,
    dollarsAnywhere: /\$/.test(body.textContent || ''),
  };
};
const ready = (want) => {
  const body = document.querySelector('#usage-host [data-role="usage-body"]');
  return !!body && body.dataset.period === String(want.days) && !body.classList.contains('usage-stale')
    && (!want.label || body.querySelector('.usage-headline-label')?.textContent === want.label);
};

export default async function run({ page, log, mock }) {
  await page.addInitScript(() => { try { if (!sessionStorage.getItem('usage-smoke')) { localStorage.removeItem('parley.usage.days'); sessionStorage.setItem('usage-smoke', '1'); } } catch {} });
  await waitForReady(page);
  await openSection(page, 'usage');
  await pollUntil(page, ready, { days: 30 }, { label: 'usage never rendered the 30-day report' });

  // 1 + 2. the default period, no cost.
  const r30 = usageReport(30);
  let s = await page.evaluate(state);
  const want = (r) => (r.totals.input_tokens + r.totals.output_tokens).toLocaleString('en-US');
  assert(s.active === '30' && s.label === 'Processed tokens', `opens on 30 days of tokens: ${JSON.stringify(s)}`);
  assert(s.headline.replace(/[^\d]/g, '') === want(r30).replace(/[^\d]/g, ''), `headline is input + output: ${s.headline} vs ${want(r30)}`);
  assert(s.sub === `Across ${r30.totals.sessions.toLocaleString('en-US')} sessions.` || s.sub.replace(/[^\d]/g, '') === String(r30.totals.sessions), `sessions line: ${s.sub}`);
  assert(s.columns === 30 && s.drawn === r30.daily.length && s.drawn < 30, `a column per day, bars only where something ran: ${s.columns}/${s.drawn}`);
  assert(s.kinds === 'input_tokens,cache_read_tokens,output_tokens' && s.legend === 'Input|Cache read|Output', `three kinds, stacked and named: ${s.kinds} / ${s.legend}`);
  const rate = Math.round((r30.totals.cache_read_tokens / (r30.totals.input_tokens + r30.totals.cache_read_tokens)) * 100);
  assert(s.hitRate === `${rate}%`, `cache hit rate ${s.hitRate} vs ${rate}%`);
  assert(s.models.length === 3 && /^gpt-6-astra: openai-codex · 72% of tokens · /.test(s.models[0]), `models by share: ${JSON.stringify(s.models)}`);
  assert(!s.modeSwitch && s.cost === null && !s.dollarsAnywhere, `no cost anywhere on a subscription: ${JSON.stringify(s)}`);
  assert(!s.overflow, 'the chart fits its column');
  assert(mock.getUsageRequests().join() === '30', `one request for 30 days: ${mock.getUsageRequests()}`);
  await toSectionTop(page, 'usage');
  await shot(page, 'usage-30d');
  log('30 days: headline, chart, totals, models; no cost shown ✓');

  // Hovering (or touching) a day names it and its three numbers.
  const box = await page.$eval('#usage-host .usage-chart', (e) => { e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
  await page.mouse.move(box.x + (box.w - 44) * 0.985, box.y + box.h / 2);
  await pollUntil(page, () => { const t = document.querySelector('#usage-host [data-role="usage-tip"]'); return !!t && !t.hidden && /Input/.test(t.textContent) && /Cache read/.test(t.textContent) && /Output/.test(t.textContent) && /session/.test(t.textContent); },
    null, { label: 'no tooltip for the day under the pointer' });
  await shot(page, 'usage-30d-tooltip');
  await page.mouse.move(2, 2);
  log('a day shows its numbers under the pointer ✓');

  // 3. switch period.
  await page.click('#usage-host [data-role="usage-period"] [data-value="7"]');
  await pollUntil(page, ready, { days: 7 }, { label: 'the 7-day report never replaced the 30-day one' });
  const r7 = usageReport(7);
  s = await page.evaluate(state);
  assert(s.active === '7' && s.columns === 7 && s.headline.replace(/[^\d]/g, '') === want(r7).replace(/[^\d]/g, ''), `7 days redrawn: ${JSON.stringify(s)}`);
  assert(mock.getUsageRequests().join() === '30,7', `period switch refetches: ${mock.getUsageRequests()}`);
  assert((await page.evaluate(() => localStorage.getItem('parley.usage.days'))) === '7', 'the period is remembered');
  await shot(page, 'usage-7d');
  await page.click('#usage-host [data-role="usage-period"] [data-value="90"]');
  await pollUntil(page, ready, { days: 90 }, { label: 'the 90-day report never rendered' });
  s = await page.evaluate(state);
  assert(s.columns === 90 && !s.overflow, `90 columns still fit: ${JSON.stringify({ columns: s.columns, overflow: s.overflow })}`);
  await shot(page, 'usage-90d');
  log('period switch refetches, redraws and is remembered ✓');

  // 4. a report with costs.
  withCost = true;
  await page.click('#usage-host [data-role="usage-period"] [data-value="30"]');
  await pollUntil(page, () => !!document.querySelector('#usage-host [data-role="usage-mode"]') && document.querySelector('#usage-host [data-role="usage-body"]')?.dataset.period === '30',
    null, { label: 'the Tokens/Cost switch never appeared for a report with costs' });
  s = await page.evaluate(state);
  const cost = usageReport(30, { cost: true }).totals.estimated_cost;
  assert(s.label === 'Processed tokens' && s.cost === `$${cost.toFixed(2)}`, `tokens first, with a cost row: ${JSON.stringify({ label: s.label, cost: s.cost })}`);
  await page.click('#usage-host [data-role="usage-mode"] [data-value="cost"]');
  await pollUntil(page, ready, { days: 30, label: 'Estimated cost' }, { label: 'Cost mode never took' });
  s = await page.evaluate(state);
  assert(s.headline === `$${cost.toFixed(2)}` && s.kinds === 'cost' && s.legend === 'Estimated cost', `cost mode: ${JSON.stringify({ headline: s.headline, kinds: s.kinds, legend: s.legend })}`);
  await shot(page, 'usage-cost');
  log('with costs: the switch appears and Cost turns the screen to dollars ✓');
}
