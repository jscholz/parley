// Phone settings = the iPhone's settings (spec G1, 2026-12-16): the root
// screen is a list of icon rows, one per section, in the desktop nav's
// names and order; a row opens the section as a nested screen with a back
// button. Replaces the 2026-10-12 foldable stack ("massive and tough to
// browse") — what it fixed still holds: the × stays reachable however far
// a screen is scrolled, and the long agent sections (Tasks, Usage, Skills,
// Memory files) come last.
import { waitForReady, pollUntil, assert } from './lib.mjs';

export const NAME = 'settings-mobile-nested';
export const DESCRIPTION = 'Phone settings: icon rows open nested section screens with back; same order as desktop; × reachable while scrolled; deep link drills; search shows hits';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = true;   // phone layout only

const open = (page) => page.evaluate(() => (document.getElementById('sb-settings') || document.getElementById('btn-settings'))?.click());
const state = (page) => page.evaluate(() => {
  const vis = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
  const rows = [...document.querySelectorAll('#settings .settings-nav-btn')].filter(vis);
  return {
    drilled: document.getElementById('settings').classList.contains('settings-drilled'),
    title: document.getElementById('settings-title').textContent.trim(),
    back: vis(document.getElementById('settings-back')),
    rows: rows.map((b) => ({ t: b.dataset.target, h: Math.round(b.getBoundingClientRect().height), icon: !!b.querySelector('svg'), chev: vis(b.querySelector('.settings-nav-chev')) })),
    groups: [...document.querySelectorAll('#settings .settings-group[data-section]')].filter(vis).map((g) => g.dataset.section),
  };
});

export default async function run({ page, log }) {
  await waitForReady(page);
  await open(page);
  await pollUntil(page, () => document.getElementById('settings')?.classList.contains('on'), null, { timeout: 4000, label: 'settings did not open' });

  // ── Root: icon rows in the desktop order, no section content ──────────
  const root = await state(page);
  const basic = root.rows.map((r) => r.t);
  log(`root rows: ${basic.join(' · ')}`);
  assert(!root.drilled && root.title === 'Settings' && !root.back, `root screen: ${JSON.stringify(root)}`);
  assert(basic.join() === 'notifications,display,agent,integrations,storage,voice,meetings', `basic rows in the desktop order, got ${basic.join(',')}`);
  assert(root.rows.every((r) => r.icon && r.chev && r.h >= 44), `every row: icon, chevron, ≥44 px: ${JSON.stringify(root.rows)}`);
  assert(root.groups.length === 0, `the root shows no section content, got ${root.groups.join(',')}`);

  // ── Tap a row: nested screen, back returns ────────────────────────────
  await page.locator('#settings .settings-nav-btn[data-target="display"]').click();
  const disp = await state(page);
  assert(disp.drilled && disp.title === 'Display' && disp.back, `Display screen: ${JSON.stringify(disp)}`);
  assert(disp.groups.join() === 'display' && disp.rows.length === 0, `only Display's content shows: ${JSON.stringify(disp)}`);
  const rowShown = await page.evaluate(() => { const r = document.getElementById('set-fontsize')?.closest('.row'); return !!r && r.offsetParent !== null; });
  assert(rowShown, 'the Display screen shows its rows');
  await page.locator('#settings-back').click();
  const back = await state(page);
  assert(!back.drilled && back.title === 'Settings' && back.rows.length === basic.length, `back returns to the list: ${JSON.stringify(back)}`);
  log('row → nested screen titled "Display" with back; back → the list ✓');

  // ── Advanced mode: the agent sections come last ───────────────────────
  await page.locator('#settings-advanced-toggle').check({ force: true });
  const adv = await state(page);
  const order = adv.rows.map((r) => r.t);
  assert(order.slice(-4).join() === 'tasks,usage,skills,memory-files', `the agent sections must come last, got ${order.join(',')}`);
  log(`advanced rows: ${order.join(' · ')} ✓`);

  // ── A long nested screen: the × stays on screen and on top ────────────
  await page.locator('#settings .settings-nav-btn[data-target="voice"]').click();
  const voice = await state(page);
  assert(voice.title === 'Voice' && voice.groups.join() === 'voice-input,voice-calls,voice-output,voice-phrases',
    `Voice holds its sub-sections: ${JSON.stringify(voice.groups)}`);
  await page.evaluate(() => { const s = document.querySelector('#settings .settings-inner'); s.scrollTop = s.scrollHeight; });
  await page.waitForTimeout(150);
  const close = await page.evaluate(() => {
    const b = document.getElementById('settings-close').getBoundingClientRect();
    const s = document.querySelector('#settings .settings-inner');
    const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return { top: b.top, bottom: b.bottom, vh: innerHeight, scrolled: s.scrollTop, hit: top?.closest('#settings-close')?.id || top?.className };
  });
  assert(close.scrolled > 200, `the Voice screen should scroll: ${close.scrolled}`);
  assert(close.top >= 0 && close.bottom <= close.vh && close.hit === 'settings-close', `× must be visible and on top while scrolled: ${JSON.stringify(close)}`);
  log(`scrolled ${close.scrolled}px: × still on screen ✓`);
  await page.evaluate(() => document.getElementById('settings-close').click());
  await pollUntil(page, () => !document.getElementById('settings')?.classList.contains('on'), null, { timeout: 3000, label: '× did not close the sheet' });

  // ── A deep link (/cron) opens straight into its screen ────────────────
  await page.evaluate(() => import('/build/settings.mjs').then((m) => m.openSettingsTo('cron')));
  // (A reopen right after a close waits out the panel's 50 ms close
  // hold, so poll for the screen rather than sample it.)
  await pollUntil(page, () => {
    const g = document.querySelector('#settings .settings-group[data-section="tasks"]');
    return document.getElementById('settings')?.classList.contains('settings-drilled') && !!g && g.offsetParent !== null;
  }, null, { timeout: 3000, label: 'deep link did not drill into Tasks' });
  const deep = await state(page);
  assert(deep.title === 'Tasks' && deep.groups.join() === 'tasks', `/cron → Settings › Tasks: ${JSON.stringify(deep)}`);
  await page.evaluate(() => document.getElementById('settings-close').click());
  await pollUntil(page, () => !document.getElementById('settings')?.classList.contains('on'), null, { timeout: 3000, label: 'close failed' });
  log('deep link /cron opens the Tasks screen ✓');

  // ── Reopen: the list again; search shows hits under the field ─────────
  await page.waitForTimeout(100);
  await open(page);
  await pollUntil(page, () => document.getElementById('settings')?.classList.contains('on') && !!document.querySelector('#settings .settings-nav-btn')?.offsetParent, null, { timeout: 4000, label: 'reopen failed' });
  assert(!(await state(page)).drilled, 'settings reopens on the list');
  await page.fill('#settings-search', 'theme');
  await pollUntil(page, () => document.getElementById('settings').classList.contains('searching'), null, { timeout: 2000, label: 'search did not start' });
  const search = await state(page);
  assert(search.rows.length === 0 && search.groups.includes('display'), `search shows its hits, not the list: ${JSON.stringify(search)}`);
  await page.fill('#settings-search', '');
  log('reopens on the list; search shows hits across sections ✓');
}
