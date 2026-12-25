// The Documents tab is ONE list (2026-12-25; replaces artifacts-list-groups,
// whose Kind | Recent grouping went with the rail — the approved mock has
// one list: open documents first, in tab order).
//   G1  documents and meetings are open rows of ONE list in insertion
//       order (a meeting between two documents stays between them); no
//       group headers, no Kind | Recent switch, no back-link toolbar
//   G2  a stored "kind" grouping from an older build no longer reorders
//       anything, and the order survives a reload
//   K1  ⌘⇧A toggles the right drawer (from Documents too); ⌘⇧E goes to
//       Activity and a second ⌘⇧E leaves it there; the Documents tab is
//       named Documents

import { waitForReady, assert, pollUntil, waitOpenDocs, openDrawerTab } from './lib.mjs';

export const NAME = 'documents-one-list';
export const DESCRIPTION = 'Documents list: one list in insertion order (meetings interleaved), no grouping, order survives reload; ⌘⇧A toggles the drawer, ⌘⇧E goes to Activity';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:documents-one-list';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'One list', messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_ol', timestamp: Date.now() / 1000 - 60 }], lastActiveAt: Date.now() });
}

const listState = (page) => page.evaluate(() => ({
  rows: Array.from(document.querySelectorAll('#doc-drawer-body .doc-shelf-open .doc-shelf-item-title')).map((t) => t.textContent.trim()),
  groups: document.querySelectorAll('#doc-drawer-body .doc-shelf-group').length,
  seg: !!document.querySelector('#doc-drawer-body .doc-shelf-seg'),
  toolbar: !!document.querySelector('#doc-drawer-body .doc-shelf-toolbar'),
  lists: document.querySelectorAll('#doc-drawer-body .doc-shelf-open').length,
}));
async function toList(page) {
  await openDrawerTab(page, 'doc');
  await pollUntil(page, () => document.querySelectorAll('#doc-drawer-body .doc-shelf-open li').length > 0, null, { timeout: 4_000, label: 'list did not show' });
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  // An older build's stored grouping must not partition the order any more.
  await page.evaluate(() => { try { localStorage.setItem('parley.artifacts.listGroup', 'kind'); } catch {} });
  const push = (title, extra = {}) => mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title, content: `# ${title}\n\nbody`, format: 'markdown', path: `/w/${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`, displayed_at: Date.now(), ...extra });
  push('Alpha plan');
  push('Standup, 4 Nov', { source: 'capture', capture_id: 'cap-ol-1' });
  push('Bravo brief');
  await waitOpenDocs(page, 3);
  await toList(page);

  // ── G1 ──────────────────────────────────────────────────────────────
  const g1 = await listState(page);
  log(`G1 ${JSON.stringify(g1)}`);
  assert(g1.rows.join('|') === 'Alpha plan|Standup, 4 Nov|Bravo brief', `G1: one list in insertion order, got ${g1.rows.join('|')}`);
  assert(g1.lists === 1 && g1.groups === 0 && !g1.seg && !g1.toolbar, `G1: no grouping chrome: ${JSON.stringify(g1)}`);
  const order = await waitOpenDocs(page, 3);
  assert(order.join('|') === g1.rows.join('|'), `G1: the hotkey order must match the list, got ${order.join('|')}`);
  log('G1 one list, insertion order, meetings interleaved ✓');

  // ── G2 ──────────────────────────────────────────────────────────────
  await page.reload({ waitUntil: 'load' });
  await waitForReady(page);
  await waitOpenDocs(page, 3);
  await toList(page);
  const g2 = await listState(page);
  assert(g2.rows.join('|') === 'Alpha plan|Standup, 4 Nov|Bravo brief' && g2.groups === 0, `G2: order and one list must survive a reload: ${JSON.stringify(g2)}`);
  log('G2 order survives a reload; a stored grouping is ignored ✓');

  // ── K1 ──────────────────────────────────────────────────────────────
  const panel = () => page.evaluate(() => ({
    open: document.body.classList.contains('pin-drawer-open'),
    doc: document.getElementById('btn-doc-drawer-rail')?.getAttribute('aria-selected') === 'true',
    activity: document.getElementById('btn-activity-drawer-rail')?.getAttribute('aria-selected') === 'true',
  }));
  await page.evaluate(() => document.getElementById('composer-input')?.focus());
  assert((await panel()).open && (await panel()).doc, 'K1: precondition — Documents open');
  await page.keyboard.press('Control+Shift+A');
  await pollUntil(page, () => !document.body.classList.contains('pin-drawer-open'), null, { timeout: 4_000, label: 'K1: ⌘⇧A should close the drawer from Documents' });
  await page.keyboard.press('Control+Shift+A');
  await pollUntil(page, () => document.body.classList.contains('pin-drawer-open') && document.getElementById('btn-doc-drawer-rail')?.getAttribute('aria-selected') === 'true', null, { timeout: 4_000, label: 'K1: ⌘⇧A should reopen on Documents' });
  await page.keyboard.press('Control+Shift+E');
  await pollUntil(page, () => document.body.classList.contains('pin-drawer-open') && document.getElementById('btn-activity-drawer-rail')?.getAttribute('aria-selected') === 'true', null, { timeout: 4_000, label: 'K1: ⌘⇧E should go to Activity' });
  await page.keyboard.press('Control+Shift+E');
  await page.waitForTimeout(300);
  const afterE = await panel();
  assert(afterE.open && afterE.activity, `K1: a second ⌘⇧E must leave Activity open (go-to): ${JSON.stringify(afterE)}`);
  const name = await page.evaluate(() => document.querySelector('#btn-doc-drawer-rail .right-drawer-tab-label')?.textContent?.trim());
  assert(name === 'Documents', `the Documents tab should be named Documents, got ${name}`);
  log('K1 ⌘⇧A toggles, ⌘⇧E goes to Activity ✓');
}
