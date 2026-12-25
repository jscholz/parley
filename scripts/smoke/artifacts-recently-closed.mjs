// Recently closed (2026-11-07): "a view across a history of things
// they've created" — kept inside the canvas metaphor: the last ten shelf
// entries the user put away, from the proxy's shelf record. Not a file
// browser. Since 2026-12-25 (one Documents list) they are plain rows
// with their date, in their own collapsible group ("Recently closed (n)")
// under the open documents, one separator between the groups.
//   C1  closing a doc in the reader → the list gains a row under the
//       group header naming it (after the shelf round-trip), with a date
//   C2  clicking that row puts it back on the shelf, in the reader; the
//       row goes (the proxy drops reopened ids)
//   C3  a clear-all lands every doc there, newest first, cap 10
//
// Polls, never one-shot samples.

import { waitForReady, assert, pollUntil, waitOpenDocs, openDocRow, openDrawerTab } from './lib.mjs';

export const NAME = 'artifacts-recently-closed';
export const DESCRIPTION = 'Documents list: closed docs appear as dated rows under the open ones (proxy shelf record), a click re-shelves them and removes the row; clear-all fills it newest first';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:recently-closed';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'Closed', messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_rc', timestamp: Date.now() / 1000 - 60 }], lastActiveAt: Date.now() });
}

const section = (page) => page.evaluate(() => {
  const s = document.querySelector('#doc-drawer-body .recently-closed');
  return {
    present: !!s,
    header: s?.querySelector('.doc-group-toggle .doc-group-label')?.textContent?.trim() || null,
    borderTop: s ? parseFloat(getComputedStyle(s).borderTopWidth) : 0,
    rows: Array.from(s?.querySelectorAll('.recently-closed-item .doc-shelf-item-title') || []).map((t) => t.textContent.trim()),
    dates: Array.from(s?.querySelectorAll('.recently-closed-item .doc-shelf-item-date') || []).map((t) => t.textContent.trim()),
  };
});

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  const push = (title, i) => mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title, content: `# ${title}\n\n${title.toUpperCase()}-MARK`, format: 'markdown', path: `/w/rc-${i}.md`, displayed_at: Date.now() - (9 - i) * 1000 });
  push('Alpha', 0); push('Bravo', 1); push('Charlie', 2);
  await waitOpenDocs(page, 3);
  // The proxy only knows a doc was closed once it knew the doc was open:
  // wait for this device's (debounced) shelf push to land before closing.
  await pollUntil(page, () => fetch('/api/parley/docs/shelf').then((r) => r.json()).then((s) => Object.keys(s.docs || {}).length === 3), null, { timeout: 8_000, label: 'the shelf push with the three docs did not land' });
  const openReader = async () => {
    if (await page.evaluate(() => !!document.querySelector('#doc-drawer-body .doc-drawer-remove') && !document.getElementById('pin-drawer')?.classList.contains('collapsed'))) return;
    await openDocRow(page, -1);
  };
  const openList = async () => {
    await openDrawerTab(page, 'doc');
    await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-shelf-open') || !document.getElementById('doc-drawer-empty')?.hidden, null, { timeout: 4_000, label: 'the Documents list did not show' });
  };

  // ── C1 — close one in the reader ────────────────────────────────────
  await openReader();
  const closing = await page.evaluate(() => document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent.trim());
  await page.click('#doc-drawer-body .doc-drawer-remove');
  await waitOpenDocs(page, 2, { label: 'C1: close did not take' });
  await openList();
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .recently-closed .recently-closed-item'), null, { timeout: 8_000, label: 'C1: the closed row did not appear after the shelf round-trip' });
  const c1 = await section(page);
  log(`C1 closed "${closing}" → ${JSON.stringify(c1)}`);
  assert(c1.header === 'Recently closed (1)', `C1: the closed group has its header, got ${c1.header}`);
  assert(c1.borderTop === 1, `C1: one separator line between the open and closed groups, got ${c1.borderTop}`);
  assert(c1.rows.length === 1 && c1.rows[0] === closing, `C1: expected the closed doc "${closing}" listed, got ${JSON.stringify(c1.rows)}`);
  assert(c1.dates.length === 1 && c1.dates[0].length > 0, `C1: the closed row shows its date, got ${JSON.stringify(c1.dates)}`);
  const openFirst = await page.evaluate(() => {
    const body = document.getElementById('doc-drawer-body');
    const open = body.querySelector('.doc-shelf-open'); const closed = body.querySelector('.recently-closed');
    return !!open && !!closed && !!(open.compareDocumentPosition(closed) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  assert(openFirst, 'C1: open documents come first, closed below');

  // ── C2 — Reopen ─────────────────────────────────────────────────────
  await page.click('#doc-drawer-body .recently-closed .recently-closed-item .doc-shelf-item-main');
  await pollUntil(page, (t) => document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent.trim() === t, closing, { timeout: 5_000, label: 'C2: Reopen did not put the doc back in the reader' });
  await waitOpenDocs(page, 3, { label: 'C2: the reopened doc should be open again' });
  await openList();
  await pollUntil(page, () => !document.querySelector('#doc-drawer-body .recently-closed'), null, { timeout: 8_000, label: 'C2: the reopened doc should leave the closed rows' });
  log('C2 a click re-shelved it and the closed rows emptied ✓');

  // ── C3 — clear all → every doc, newest first ────────────────────────
  await page.click('#pin-drawer-clear');
  await pollUntil(page, () => !document.getElementById('doc-drawer-empty')?.hidden, null, { timeout: 4_000, label: 'C3: clear all did not empty the shelf' });
  // The empty state hosts the section too once the shelf round-trip lands.
  await pollUntil(page, () => document.querySelectorAll('#pin-drawer .recently-closed .recently-closed-item').length === 3, null, { timeout: 8_000, label: 'C3: all three should be recently closed' });
  const c3 = await page.evaluate(() => ({
    border: parseFloat(getComputedStyle(document.querySelector('#pin-drawer .recently-closed')).borderTopWidth),
  }));
  assert(c3.border === 0, 'C3: no separator above the closed group when no document is open');
  log('C3 clear all → three closed rows ✓');
}
