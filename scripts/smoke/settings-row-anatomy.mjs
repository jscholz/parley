// Scenario: every Settings row has ONE anatomy (2026-12-14, his review of
// the Notifications pane: "consistent justification of sliders and one per
// row").
//
//   .row = label (+ muted description) on the left, ONE control group at the
//   row's right edge. Sliders are one fixed width with the readout to their
//   right, in every section — including a slider the AGENT publishes. Push
//   categories are a list of rows, one toggle each, not a grid. Multi-line
//   editors (chip lists) sit under their label at full width.
//
// Mocked schema adds a slider, a toggle, a text field and a string-list so
// agent-published rows are measured by the same rules as hand-written ones.
// Also covers the nav search: a pure filter over the rendered rows.
import { waitForReady, openSettingsSection, assert } from './lib.mjs';

export const NAME = 'settings-row-anatomy';
export const DESCRIPTION = 'settings rows: label left, one control at the right edge; sliders one width everywhere; push categories one per row; search filters rows';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.setSettingsSchema([
    { id: 'model', label: 'Model', description: 'Answers every chat.', category: 'Agent', type: 'enum', value: 'a', options: [{ value: 'a', label: 'A' }] },
    { id: 'temperature', label: 'Temperature', description: 'Higher is more varied.', category: 'Agent', type: 'slider', value: 0.7, min: 0, max: 2, step: 0.1 },
    { id: 'tools', label: 'Tools', description: 'Let the agent run tools.', category: 'Agent', type: 'toggle', value: true },
    { id: 'persona', label: 'Persona', category: 'Agent', type: 'text', value: 'x' },
    { id: 'favourites', label: 'Favourites', description: 'Shown first.', category: 'Agent', type: 'string-list', value: ['one'] },
    { id: 'fork_gain', label: 'Mic gain', description: 'A fork-published slider.', category: 'Voice input', type: 'slider', value: 3, min: 0, max: 10 },
  ]);
}

/** Geometry of every visible row in the visible groups. */
const measure = (page) => page.evaluate(() => {
  const out = [];
  for (const row of document.querySelectorAll('#settings .settings-group:not([hidden]) .row')) {
    // Menu-grammar choice rows (icon, label, value, chevron) have their own anatomy.
    if (row.offsetParent === null || row.classList.contains('row-note') || row.querySelector(':scope > .menu-row')) continue;
    const text = row.querySelector(':scope > .row-text');
    const control = row.querySelector(':scope > .row-control');
    const label = row.matches("button.settings-link") ? text : text?.querySelector('label');
    const r = row.getBoundingClientRect();
    const t = text?.getBoundingClientRect();
    const c = control?.getBoundingClientRect();
    const range = control?.querySelector(':scope > input[type=range]');
    const val = control?.querySelector(':scope > .val');
    const last = control?.lastElementChild?.getBoundingClientRect();
    out.push({
      id: row.dataset.agentSetting || label?.getAttribute('for') || label?.textContent || '?',
      wide: row.classList.contains('row-wide'), hasText: !!text, hasControl: !!control, hasLabel: !!label,
      extraChildren: Array.from(row.children).filter((el) => el !== text && el !== control && !el.classList.contains('row-below')).length,
      rowRight: r.right, textLeft: t?.left, rowLeft: r.left, controlRight: c?.right, lastRight: last?.right,
      controlLeft: c?.left, textRight: t?.right, controlTop: c?.top, textBottom: t?.bottom,
      toggles: control ? control.querySelectorAll('input[type=checkbox]').length : 0,
      rangeWidth: range ? range.getBoundingClientRect().width : null,
      valAfterRange: range && val ? val.getBoundingClientRect().left >= range.getBoundingClientRect().right : null,
    });
  }
  return out;
});

function checkRows(rows, where) {
  assert(rows.length > 0, `${where}: rows are on screen`);
  for (const r of rows) {
    assert(r.hasText && r.hasControl && r.hasLabel && r.extraChildren === 0, `${where}/${r.id}: row is text + control only: ${JSON.stringify(r)}`);
    assert(Math.abs(r.textLeft - r.rowLeft) < 1, `${where}/${r.id}: label starts at the row's left edge`);
    assert(r.toggles <= 1, `${where}/${r.id}: at most one toggle per row`);
    if (r.wide) {
      assert(r.controlTop >= r.textBottom, `${where}/${r.id}: a wide row's editor sits under its label`);
    } else {
      assert(Math.abs(r.lastRight - r.rowRight) < 1.5, `${where}/${r.id}: control ends at the row's right edge (${r.lastRight} vs ${r.rowRight})`);
      assert(r.controlLeft >= r.textRight - 1, `${where}/${r.id}: control is to the right of the label`);
    }
    if (r.rangeWidth != null) assert(r.valAfterRange === true, `${where}/${r.id}: slider readout is to the right of the slider`);
  }
}

async function show(page, target) {
  await page.evaluate((t) => document.querySelector(`.settings-nav-btn[data-target="${t}"]`).click(), target);
  await page.waitForFunction((t) => document.querySelector(`.settings-nav-btn[data-target="${t}"]`).classList.contains('active'), target, { timeout: 2000 });
}

export default async function run({ page, log }) {
  await waitForReady(page);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.evaluate(() => { try { localStorage.setItem('parley.settings.advanced', '1'); } catch {} });
  await page.reload();
  await waitForReady(page);
  await openSettingsSection(page, 'agent');
  await page.waitForSelector('#settings [data-agent-setting="temperature"] input[type=range]', { timeout: 4000 });

  const sliderWidths = new Map();
  let total = 0;
  for (const target of ['notifications', 'display', 'agent', 'voice', 'meetings', 'interaction', 'storage']) {
    await show(page, target);
    if (target === 'notifications') {
      // Push categories: opened from the heading row's roll-up control.
      await page.click('#set-push-categories-toggle');
      await page.waitForSelector('#set-push-categories-grid:not([hidden])', { timeout: 2000 });
    }
    if (target === 'storage') await page.waitForSelector('#storage-host .storage-policy .row', { timeout: 5000 });
    const rows = await measure(page);
    checkRows(rows, target);
    total += rows.length;
    for (const r of rows) if (r.rangeWidth != null) sliderWidths.set(`${target}/${r.id}`, Math.round(r.rangeWidth));
  }
  const widths = new Set(sliderWidths.values());
  assert(sliderWidths.size >= 8, `sliders measured across sections: ${JSON.stringify([...sliderWidths])}`);
  assert(widths.size === 1, `every slider is the same width: ${JSON.stringify([...sliderWidths])}`);
  assert(sliderWidths.has('agent/temperature') && sliderWidths.has('voice/fork_gain'), 'agent-published sliders are measured with the rest');
  log(`${total} rows in 7 sections: label left, control right; ${sliderWidths.size} sliders all ${[...widths][0]}px ✓`);

  // Push categories: one row per category, stacked — never two on a line.
  await show(page, 'notifications');
  const cats = await page.evaluate(() => Array.from(document.querySelectorAll('#set-push-categories-grid .row')).map((r) => {
    const b = r.getBoundingClientRect();
    return { top: b.top, left: b.left, toggles: r.querySelectorAll('input[data-push-kind]').length };
  }));
  assert(cats.length === 3 && cats.every((c) => c.toggles === 1), `three category rows, one toggle each: ${JSON.stringify(cats)}`);
  assert(cats[0].top < cats[1].top && cats[1].top < cats[2].top && new Set(cats.map((c) => Math.round(c.left))).size === 1, `categories are stacked: ${JSON.stringify(cats)}`);
  log('push categories: three stacked rows ✓');

  // Search: a filter over the rendered rows, across sections, agent rows included.
  await page.fill('#settings-search', 'temperature');
  await page.waitForFunction(() => document.getElementById('settings').classList.contains('searching'), null, { timeout: 2000 });
  const hit = await page.evaluate(() => Array.from(document.querySelectorAll('#settings .row')).filter((r) => r.offsetParent !== null)
    .map((r) => r.dataset.agentSetting || r.querySelector('label')?.textContent));
  assert(hit.length === 1 && hit[0] === 'temperature', `search "temperature" leaves one row: ${JSON.stringify(hit)}`);
  await page.fill('#settings-search', 'zzzz-nothing');
  await page.waitForSelector('#settings-search-empty:not([hidden])', { timeout: 2000 });
  await page.fill('#settings-search', '');
  await page.waitForFunction(() => !document.getElementById('settings').classList.contains('searching'), null, { timeout: 2000 });
  const back = await page.evaluate(() => ({
    visibleGroups: Array.from(document.querySelectorAll('#settings .settings-group')).filter((g) => g.offsetParent !== null).map((g) => g.dataset.section),
    misses: document.querySelectorAll('#settings .search-miss, #settings .search-empty').length,
  }));
  assert(back.visibleGroups.length === 1 && back.visibleGroups[0] === 'notifications' && back.misses === 0, `clearing search restores the section: ${JSON.stringify(back)}`);
  log('search filters rows across sections and clears cleanly ✓');

  // Phone width: small controls stay right, wide ones stack under the label.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await waitForReady(page);
  await page.evaluate(() => document.getElementById('sb-settings').click());
  await page.waitForFunction(() => document.getElementById('settings').classList.contains('on'), null, { timeout: 3000 });
  // Phone settings are nested screens (spec G1): open each control's own
  // section before measuring it.
  const phone = await page.evaluate(() => {
    const geo = (id) => {
      const el = document.getElementById(id);
      const g = el.closest('.settings-group');
      const target = g.dataset.navTarget || g.dataset.section;
      document.querySelector(`#settings .settings-nav-btn[data-target="${target}"]`)?.click();
      const row = el.closest('.row');
      const t = row.querySelector('.row-text').getBoundingClientRect(); const e = el.getBoundingClientRect(); const r = row.getBoundingClientRect();
      const out = { under: e.top >= t.bottom - 1, right: Math.abs(e.right - r.right) < 1.5 && e.left >= t.right - 1, width: e.width, rowWidth: r.width };
      document.getElementById('settings-back')?.click();
      return out;
    };
    const inner = document.querySelector('#settings .settings-inner');
    return { slider: geo('set-fontsize'), toggle: geo('set-wake'), overflow: inner.scrollWidth - inner.clientWidth };
  });
  assert(phone.slider.under && phone.slider.width > phone.slider.rowWidth * 0.6, `phone: slider stacks under its label, wide: ${JSON.stringify(phone.slider)}`);
  assert(phone.toggle.right && !phone.toggle.under, `phone: a toggle stays at the right edge: ${JSON.stringify(phone.toggle)}`);
  assert(phone.overflow <= 0, `phone: no horizontal overflow (${phone.overflow}px)`);
  log('phone: slider under its label, toggle at the right edge, no overflow ✓');
}
