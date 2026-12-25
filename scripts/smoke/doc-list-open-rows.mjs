// The Documents tab's ONE list (2026-12-25 — ported from doc-rail-tabs,
// the per-document rail tabs it replaced): the OPEN documents first,
// one row each, in tab order.
//
// Covered here:
//   1. One open row per doc, INSERTION order (not the shelf's
//      newest-first), each with the open dot; no closed group when nothing
//      was closed.
//   2. Glyph anatomy: plain docs carry their kind glyph; capture docs
//      keep the record glyph.
//   3. A row click switches the reader; the list's active row tracks
//      the reader's doc.
//   4. Rows are not toggles: clicking the doc already being read opens
//      its reader and the drawer stays open.
//   5. The Documents TAB from a reader goes to the list (no collapse);
//      on the list it leaves the drawer open (go-to, never a toggle); the
//      header toggle closes and reopens on the list.
//   6. Honesty: the Documents tab stays the selected tab in BOTH views;
//      the reader's back control returns to the list.

import { waitForReady, openDrawerTab, waitOpenDocs, pollUntil, assert } from './lib.mjs';

export const NAME = 'doc-list-open-rows';
export const DESCRIPTION = 'Documents list: open rows in insertion order with dot + kind glyph, row click switches the reader, tab is go-to, back returns to the list';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT_ID = 'mock-doc-list-rows-chat';

export function MOCK_SETUP(mock) {
  const t0 = Date.now() / 1000 - 60;
  mock.addChat(CHAT_ID, {
    title: 'Doc list rows chat',
    messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_rows_seed', timestamp: t0 }],
    lastActiveAt: Date.now() - 1000,
  });
}

const rows = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#doc-drawer-body .doc-shelf-open li.doc-shelf-item')).map((li) => ({
  title: li.querySelector('.doc-shelf-item-title')?.textContent?.trim(),
  dot: !!li.querySelector('.doc-shelf-open-dot'),
  kind: !!li.querySelector('.doc-kind-glyph'),
  capture: !!li.querySelector('.doc-capture-glyph'),
  active: li.classList.contains('active'),
})));
const docsTabSelected = (page) => page.evaluate(() => document.getElementById('btn-doc-drawer-rail')?.getAttribute('aria-selected') === 'true');
const readerHas = (page, mark) => pollUntil(page, (m) => document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes(m), mark, { timeout: 4_000, label: `reader should show ${mark}` });
const listShown = (page, n) => pollUntil(page, (k) => document.body.classList.contains('pin-drawer-open') && document.querySelectorAll('#doc-drawer-body .doc-shelf-open li.doc-shelf-item').length === k, n, { timeout: 4_000, label: 'list should show' });

export default async function run({ page, log, mock }) {
  await waitForReady(page);

  const push = (title, content, path, format = 'markdown', extra = {}) => mock.pushEnvelope({
    type: 'doc_show', chat_id: CHAT_ID, title, content, format, path, ...extra,
  });
  push('Alpha doc', '# Alpha\n\nALPHA-MARK', '/w/alpha.md');
  push('Bravo doc', 'BRAVO-MARK', '/w/bravo.txt', 'text');
  push('Meeting: standup', '# Standup\n\nCAP-MARK', '/cap/standup.md', 'markdown', { source: 'capture', capture_id: 'cap-tabs-1' });
  await waitOpenDocs(page, 3);
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-drawer-header'), null, { timeout: 4_000, label: 'the last push should open its reader' });

  // 1 + 2 — open rows, insertion order, dot, glyphs.
  await openDrawerTab(page, 'doc');   // reader → list
  await listShown(page, 3);
  const r = await rows(page);
  assert(JSON.stringify(r.map((x) => x.title)) === JSON.stringify(['Alpha doc', 'Bravo doc', 'Meeting: standup']), `open rows must be in insertion order, got ${JSON.stringify(r.map((x) => x.title))}`);
  assert(r.every((x) => x.dot), 'every open row carries the open dot');
  assert(r[0].kind && r[1].kind && !r[0].capture, `plain docs carry their kind glyph: ${JSON.stringify(r)}`);
  assert(r[2].capture, `the capture doc keeps the record glyph: ${JSON.stringify(r)}`);
  assert(r[2].active, 'the doc last read (the capture) is the active row');
  const closedGroup = await page.evaluate(() => !!document.querySelector('#doc-drawer-body .recently-closed'));
  assert(!closedGroup, 'no closed group (and no separator) while nothing was closed');
  log('1–2 three open rows in insertion order, dots, glyphs ✓');

  // 3 — a row click switches the reader; the active row tracks it.
  await page.click('#doc-drawer-body .doc-shelf-open li.doc-shelf-item:nth-child(1) .doc-shelf-item-main');
  await readerHas(page, 'ALPHA-MARK');
  assert(await docsTabSelected(page), '6: Documents stays the selected tab in the reader');
  await page.click('#doc-drawer-body .doc-drawer-back');
  await listShown(page, 3);
  assert((await rows(page))[0].active, '3: the active row follows the reader');
  assert(await docsTabSelected(page), '6: Documents stays the selected tab on the list');
  log('3 + 6 row click switches the reader; back returns to the list; tab honest in both views ✓');

  // 4 — rows are not toggles.
  await page.click('#doc-drawer-body .doc-shelf-open li.doc-shelf-item:nth-child(1) .doc-shelf-item-main');
  await readerHas(page, 'ALPHA-MARK');
  assert(await page.evaluate(() => document.body.classList.contains('pin-drawer-open')), '4: opening the doc already read keeps the drawer open');
  log('4 the active doc row opens its reader, never closes the drawer ✓');

  // 5 — the Documents tab is go-to; the header toggle closes.
  await page.click('#btn-doc-drawer-rail');   // reader → list
  await listShown(page, 3);
  await page.click('#btn-doc-drawer-rail');   // list → stays
  await page.waitForTimeout(300);
  await listShown(page, 3);
  await page.click('#btn-right-drawer');
  await pollUntil(page, () => !document.body.classList.contains('pin-drawer-open'), null, { timeout: 4_000, label: '5: header toggle should close' });
  await page.click('#btn-right-drawer');
  await listShown(page, 3);
  log('5 Documents tab: reader → list, list stays; header toggle closes and reopens on the list ✓');

  // 6c — back to a reader from the list.
  await page.click('#doc-drawer-body .doc-shelf-open li.doc-shelf-item:nth-child(2) .doc-shelf-item-main');
  await readerHas(page, 'BRAVO-MARK');
  log('6 list row → reader ✓');
}
