// Open-document DRAG-REORDER in the Documents list (2026-12-25 — ported
// from doc-rail-reorder; the rail's per-doc tabs are gone, their reorder
// lives on the list's open rows, same SortableJS bundle, same order
// store). The order persists in docStore's localStorage snapshot, and the
// ⌘⇧n hotkeys follow the new order (a deliberate reorder renumbers).
//
// Covered here:
//   1. Real mouse drag: the top open row dragged below the second → the
//      DOM order flips, and the drop does NOT open the dragged document.
//   2. The order survives a reload (persisted `order` field).
//   3. Hotkey 1 (⌃⇧1) selects the doc NOW at the top — numbering follows
//      the list order, not push order — and the rows' key hints follow.
//   4. A press on a row's × is a close, never a drag.
//   5. Rows below the hairline (recently closed) are not draggable.

import { waitForReady, openDrawerTab, waitOpenDocs, pollUntil, assert } from './lib.mjs';

export const NAME = 'doc-list-reorder';
export const DESCRIPTION = 'Documents list drag-reorder: open rows reorder by drag (no open on drop), persists across reload, hotkeys + hints follow, × is not a drag, closed rows not draggable';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT_ID = 'mock-doc-list-reorder-chat';

export function MOCK_SETUP(mock) {
  const t0 = Date.now() / 1000 - 60;
  mock.addChat(CHAT_ID, {
    title: 'Doc list reorder chat',
    messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_reorder_seed', timestamp: t0 }],
    lastActiveAt: Date.now() - 1000,
  });
}

const rowTitles = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#doc-drawer-body .doc-shelf-open .doc-shelf-item-title')].map((t) => t.textContent.trim()));
const rowHints = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#doc-drawer-body .doc-shelf-open li.doc-shelf-item')].map((li) => li.querySelector('.doc-shelf-item-key')?.textContent?.trim() || ''));

async function toList(page) {
  await openDrawerTab(page, 'doc');
  await pollUntil(page, () => document.querySelectorAll('#doc-drawer-body .doc-shelf-open li.doc-shelf-item').length > 0, null, { timeout: 4_000, label: 'list did not show' });
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);

  const push = (title, content, path) => mock.pushEnvelope({
    type: 'doc_show', chat_id: CHAT_ID, title, content, format: 'markdown', path,
  });
  push('Alpha', '# A\n\nALPHA-MARK', '/w/a.md');
  push('Bravo', '# B\n\nBRAVO-MARK', '/w/b.md');
  push('Charlie', '# C\n\nCHARLIE-MARK', '/w/c.md');
  await waitOpenDocs(page, 3);
  await toList(page);
  assert(JSON.stringify(await rowTitles(page)) === JSON.stringify(['Alpha', 'Bravo', 'Charlie']), `precondition: insertion order, got ${JSON.stringify(await rowTitles(page))}`);

  // Wait for the lazily-loaded Sortable to attach before dragging — the
  // bundle import races the first render.
  await page.waitForTimeout(600);

  // 1. Drag Alpha (top) below Bravo. forceFallback + fallbackTolerance 4
  // and no mouse delay: a plain down-move-up with steps engages it.
  const first = await page.locator('#doc-drawer-body .doc-shelf-open li.doc-shelf-item').first().boundingBox();
  if (!first) throw new Error('no bounding box for the first row');
  const startX = first.x + first.width / 3;
  const startY = first.y + first.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) {
    await page.mouse.move(startX, startY + ((first.height + 12) * i) / 8, { steps: 2 });
    await page.waitForTimeout(30);
  }
  await page.mouse.up();
  await pollUntil(page, () => [...document.querySelectorAll('#doc-drawer-body .doc-shelf-open .doc-shelf-item-title')].map((t) => t.textContent.trim()).join(',') === 'Bravo,Alpha,Charlie',
    null, { timeout: 4_000, label: '1: drag did not move Alpha below Bravo' });
  await page.waitForTimeout(400);
  const stillList = await page.evaluate(() => !!document.querySelector('#doc-drawer-body .doc-shelf-open') && !document.querySelector('#doc-drawer-body .doc-drawer-header'));
  assert(stillList, '1: the drop must not open the dragged document');
  log('1 drag moved Alpha below Bravo; the drop did not open it ✓');

  // 2. Reload → the persisted order (not push order) hydrates.
  await page.reload();
  await waitForReady(page);
  const after = await waitOpenDocs(page, 3);
  assert(JSON.stringify(after) === JSON.stringify(['Bravo', 'Alpha', 'Charlie']), `2: reorder must survive reload, got ${JSON.stringify(after)}`);
  log('2 reorder survived a reload ✓');

  // 3. Hotkey numbering follows the new order: position 1 is Bravo now,
  // and the list's hints say so.
  await page.keyboard.press('Control+Shift+Digit1');
  await pollUntil(page, () => document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('BRAVO-MARK'), null, { timeout: 4_000, label: '3: ⌃⇧1 must select the doc now at the top' });
  await toList(page);
  assert(JSON.stringify(await rowTitles(page)) === JSON.stringify(['Bravo', 'Alpha', 'Charlie']), `3: list must mirror the order, got ${JSON.stringify(await rowTitles(page))}`);
  const hints = (await rowHints(page)).map((h) => h.replace(/\s/g, ''));
  assert(hints.join('|') === 'Ctrl+Shift+1|Ctrl+Shift+2|Ctrl+Shift+3', `3: hints follow the positions, got ${hints.join('|')}`);
  log('3 ⌃⇧1 selects the doc now at the top; rows and hints follow ✓');

  // 4. A press on the × closes; it is never a drag.
  const second = page.locator('#doc-drawer-body .doc-shelf-open li.doc-shelf-item').nth(1);
  await second.hover();
  const x = await second.locator('.doc-shelf-item-close').boundingBox();
  await page.mouse.move(x.x + x.width / 2, x.y + x.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  await pollUntil(page, () => [...document.querySelectorAll('#doc-drawer-body .doc-shelf-open .doc-shelf-item-title')].map((t) => t.textContent.trim()).join(',') === 'Bravo,Charlie',
    null, { timeout: 4_000, label: '4: × must close Alpha (no drag)' });
  log('4 × closes the row, never drags ✓');

  // 5. Closed rows (below the hairline) are not draggable: only the
  // open list carries the Sortable instance.
  const closedRows = await page.evaluate(() => document.querySelectorAll('#doc-drawer-body .recently-closed li.recently-closed-item').length);
  const openSortable = await page.evaluate(() => {
    const ul = document.querySelector('#doc-drawer-body .doc-shelf-open');
    return !!ul && Object.keys(ul).some((k) => /^Sortable/.test(k));
  });
  assert(openSortable, '5: the open list must carry the drag-reorder (probe sanity)');
  const closedDraggable = await page.evaluate(() => {
    const ul = document.querySelector('#doc-drawer-body .doc-shelf-closed-list');
    if (!ul) return false;
    return Object.keys(ul).some((k) => /^Sortable/.test(k)) || !!ul.querySelector('[draggable="true"]');
  });
  assert(!closedDraggable, '5: recently-closed rows must not be draggable');
  log(`5 closed rows (${closedRows}) are not draggable ✓`);
}
