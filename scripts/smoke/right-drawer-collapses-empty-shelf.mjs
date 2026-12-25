// Regression (a fresh box): the expanded shelf could not be collapsed
// (ported from right-rail-collapses-empty-shelf, 2026-12-25).
//
// Cause then: with NO documents the doc panel forces its view back to
// 'reader' on every render (the empty state is not a list), and the
// Documents rail button treated "reader in front" as "go to the list", so
// on an empty shelf the drawer could never be collapsed from the button
// that opened it. With no rail, the drawer's one opener/closer is the
// header toggle (tabs are go-to), so the contract is now:
//
//   T1  on an empty shelf, for each tab (Documents, Saved, Activity): the
//       header toggle opens the drawer, the tab shows, and the SAME toggle
//       collapses it — twice in a row
//   T2  ⌘0's routine (openAllDocs) keeps its toggle parity when empty
//   T3  with a document in the reader the Documents tab goes to the list
//       (drawer stays open); the header toggle then collapses it
import { waitForReady, assert, waitOpenDocs } from './lib.mjs';

export const NAME = 'right-drawer-collapses-empty-shelf';
export const DESCRIPTION = 'Right drawer: the header toggle opens and collapses the drawer on every tab, including Documents on an empty shelf';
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
  assert((await waitOpenDocs(page, 0)).length === 0, 'the shelf starts empty');

  // ── T1 ──────────────────────────────────────────────────────────────
  for (const [id, name] of [['btn-doc-drawer-rail', 'Documents'], ['btn-pin-drawer-rail', 'Saved'], ['btn-activity-drawer-rail', 'Activity']]) {
    for (let round = 1; round <= 2; round++) {
      await page.click('#btn-right-drawer');
      await drawerIs(page, true).catch(() => { throw new Error(`T1: the toggle did not open the drawer (${name}, round ${round})`); });
      await page.click(`#${id}`);
      await page.waitForFunction((i) => document.getElementById(i)?.getAttribute('aria-selected') === 'true', id, { timeout: 4_000 });
      await page.click(`#${id}`);   // a second tab click never collapses (go-to)…
      await page.waitForTimeout(250);
      await drawerIs(page, true).catch(() => { throw new Error(`T1: a click on the ${name} tab collapsed the drawer`); });
      await page.click('#btn-right-drawer');   // …the toggle does
      await drawerIs(page, false).catch(() => { throw new Error(`T1: the toggle did not collapse the drawer on ${name} (round ${round})`); });
    }
  }
  log('T1 on an empty shelf the toggle opens and collapses the drawer on every tab ✓');

  // ── T2 ──────────────────────────────────────────────────────────────
  // ⌘0 lives under the open-document prefix (⌘⌥ / Ctrl+Alt by default).
  await page.keyboard.press('ControlOrMeta+Alt+Digit0');
  const opened = await drawerIs(page, true).then(() => true, () => false);
  if (opened) {
    await page.keyboard.press('ControlOrMeta+Alt+Digit0');
    await drawerIs(page, false).catch(() => { throw new Error('T2: the all-documents hotkey opened the empty shelf but did not collapse it'); });
    log('T2 the all-documents hotkey toggles on an empty shelf ✓');
  } else {
    throw new Error('T2: the all-documents hotkey (prefix + 0) did not open the drawer');
  }

  // ── T3 ──────────────────────────────────────────────────────────────
  mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title: 'Alpha notes', content: `# Alpha\n\n${'text. '.repeat(40)}`, format: 'markdown', path: '/w/collapse-0.md', displayed_at: Date.now() });
  await waitOpenDocs(page, 1);
  await drawerIs(page, true);   // an agent push opens the reader
  await page.waitForFunction(() => { const p = document.getElementById('doc-drawer-panel'); return !!p && !p.hidden && !!p.querySelector('.doc-drawer-header'); }, null, { timeout: 8_000, polling: 100 });
  await page.click('#btn-doc-drawer-rail');
  await page.waitForFunction(() => !!document.querySelector('#doc-drawer-body .doc-shelf-open'), null, { timeout: 4_000 })
    .catch(() => { throw new Error('T3: with a document in the reader, Documents should go to the list'); });
  await drawerIs(page, true);
  await page.click('#btn-right-drawer');
  await drawerIs(page, false).catch(() => { throw new Error('T3: the toggle should collapse the drawer from the list'); });
  log('T3 with a document: reader → list (open) → toggle collapses ✓');
}
