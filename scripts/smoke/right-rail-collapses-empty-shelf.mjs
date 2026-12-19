// FIELD, 2026-12-19 (a fresh box): "I expanded the right sidebar, but it
// won't collapse."
//
// Cause: with NO documents the doc panel forces its view back to 'reader'
// on every render (the empty state is not a list). The Documents rail
// button treats "reader in front" as "go to the list" instead of closing,
// so on an empty shelf every click re-opened the panel and the drawer
// could never be collapsed from the button that opened it. A box with
// documents never showed it; a brand-new one always did.
//
//   T1  each rail button (Documents, Saved, Activity) opens the drawer and
//       the same button collapses it — with an empty shelf
//   T2  ⌘0's routine (openAllDocs) has the same toggle parity when empty
//   T3  with a document in the reader the Documents button still goes to
//       the list first, and only then closes (the 2026-10-21 contract)
import { waitForReady, assert } from './lib.mjs';

export const NAME = 'right-rail-collapses-empty-shelf';
export const DESCRIPTION = 'Right rail: every rail button that opens the drawer also collapses it, including Documents on an empty shelf';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:rail-collapse';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'Rail', messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_rc', timestamp: Date.now() / 1000 - 60 }], lastActiveAt: Date.now() });
}

const drawerIs = (page, open) => page.waitForFunction((want) => {
  const d = document.getElementById('pin-drawer');
  return !!d && (!d.classList.contains('collapsed')) === want && d.getAttribute('aria-expanded') === String(want);
}, open, { timeout: 8_000, polling: 100 });

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await drawerIs(page, false);
  assert(await page.$$eval('.doc-rail-tab', (t) => t.length) === 0, 'the shelf starts empty');

  // ── T1 ──────────────────────────────────────────────────────────────
  for (const [id, name] of [['btn-doc-drawer-rail', 'Documents'], ['btn-pin-drawer-rail', 'Saved'], ['btn-activity-drawer-rail', 'Activity']]) {
    await page.click(`#${id}`);
    await drawerIs(page, true).catch(() => { throw new Error(`T1: ${name} did not open the drawer`); });
    await page.click(`#${id}`);
    await drawerIs(page, false).catch(() => { throw new Error(`T1: ${name} opened the drawer but a second click did not collapse it`); });
    // And again: the state it leaves behind must not break the next round.
    await page.click(`#${id}`);
    await drawerIs(page, true).catch(() => { throw new Error(`T1: ${name} did not re-open the drawer`); });
    await page.click(`#${id}`);
    await drawerIs(page, false).catch(() => { throw new Error(`T1: ${name} did not collapse the drawer the second time`); });
  }
  log('T1 every rail button opens and collapses the drawer on an empty shelf ✓');

  // ── T2 ──────────────────────────────────────────────────────────────
  await page.keyboard.press('ControlOrMeta+0');
  const opened = await drawerIs(page, true).then(() => true, () => false);
  if (opened) {
    await page.keyboard.press('ControlOrMeta+0');
    await drawerIs(page, false).catch(() => { throw new Error('T2: the all-documents hotkey opened the empty shelf but did not collapse it'); });
    log('T2 the all-documents hotkey toggles on an empty shelf ✓');
  } else {
    log('T2 skipped: the all-documents hotkey is not bound to Ctrl/⌘+0 in this build');
  }

  // ── T3 ──────────────────────────────────────────────────────────────
  mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title: 'Alpha notes', content: `# Alpha\n\n${'text. '.repeat(40)}`, format: 'markdown', path: '/w/collapse-0.md', displayed_at: Date.now() });
  await page.waitForFunction(() => document.querySelectorAll('.doc-rail-tab').length === 1, null, { timeout: 8_000, polling: 100 });
  // A pushed document may open the reader by itself; if it did not, its tab does.
  const isOpen = () => page.evaluate(() => !document.getElementById('pin-drawer').classList.contains('collapsed'));
  for (let i = 0; i < 20 && !(await isOpen()); i++) await page.waitForTimeout(100);
  if (!(await isOpen())) await page.click('.doc-rail-tab');
  await drawerIs(page, true);
  await page.waitForFunction(() => { const p = document.getElementById('doc-drawer-panel'); return !!p && !p.hidden && /Alpha/.test(p.textContent || ''); }, null, { timeout: 8_000, polling: 100 });
  await page.click('#btn-doc-drawer-rail');
  await page.waitForTimeout(300);
  await drawerIs(page, true).catch(() => { throw new Error('T3: with a document in the reader, Documents should go to the list, not close'); });
  await page.click('#btn-doc-drawer-rail');
  await drawerIs(page, false).catch(() => { throw new Error('T3: with the list in front, Documents should collapse the drawer'); });
  log('T3 with a document: reader → list → collapsed ✓');
}
