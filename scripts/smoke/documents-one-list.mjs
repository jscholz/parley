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
//   S1  exactly ONE separator between the open rows and the closed rows
//       (the closed section once also drew Recently Deleted's border, a
//       second line 14 px lower); a "Recently closed" caption only while
//       closed rows exist; no stray line with no open rows, no closed rows,
//       or neither
//   T1  no row's title, tooltip or label carries a filesystem path
//       (/home/…, a .md path, a cap_ id) — open, closed and deleted rows

import { waitForReady, assert, pollUntil, waitOpenDocs, openDrawerTab } from './lib.mjs';

export const NAME = 'documents-one-list';
export const DESCRIPTION = 'Documents list: one list in insertion order (meetings interleaved), no grouping, order survives reload; ⌘⇧A toggles the drawer, ⌘⇧E goes to Activity';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:documents-one-list';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'One list', messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_ol', timestamp: Date.now() / 1000 - 60 }], lastActiveAt: Date.now() });
  // One deleted meeting, so the Recently Deleted section (with its own
  // border) sits under the closed rows as in the field.
  mock.addCapture(CHAT, { id: 'cap_ol_deleted', title: 'Hallway note', status: 'discarded', preDiscardStatus: 'complete', discardedAt: Date.now() - 3_600_000, segments: [{ seq: 0, bytes: 512_000 }] });
}

/** Horizontal lines drawn between the open list and the first closed row:
 *  elements in that band that are thin filled bars or carry a visible
 *  top/bottom border. Also reports the caption and what sits above the
 *  closed rows when no open rows exist. */
const separators = (page) => page.evaluate(() => {
  const root = document.getElementById('doc-drawer-panel');
  const open = root.querySelector('.doc-shelf-open li.doc-shelf-item:last-child');
  const closed = root.querySelector('.recently-closed-item');
  const top = open ? open.getBoundingClientRect().bottom : (root.querySelector('.recently-closed')?.getBoundingClientRect().top ?? 0) - 1;
  const bottom = closed ? closed.getBoundingClientRect().top : top;
  const lines = [];
  for (const el of root.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    const cs = getComputedStyle(el);
    const filledBar = r.height > 0 && r.height <= 2 && cs.backgroundColor !== 'rgba(0, 0, 0, 0)';
    const bt = parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none';
    const bb = parseFloat(cs.borderBottomWidth) > 0 && cs.borderBottomStyle !== 'none';
    const ys = [];
    if (filledBar) ys.push(r.top);
    if (bt) ys.push(r.top);
    if (bb) ys.push(r.bottom);
    for (const y of ys) if (y >= top - 0.5 && y <= bottom + 0.5) lines.push(`${el.className || el.tagName}@${Math.round(y)}`);
  }
  return {
    lines,
    caption: root.querySelector('.doc-shelf-caption')?.textContent?.trim() || null,
    openRows: root.querySelectorAll('.doc-shelf-open li.doc-shelf-item').length,
    closedRows: root.querySelectorAll('.recently-closed-item').length,
  };
});

/** Every title / tooltip / label on a document row in the panel, after
 *  hovering each row (the tooltip adds the full title when truncated). */
const PATHISH = /\/(?:home|srv|Users)\/|\/[\w.-]+\.md\b|cap_/;
async function pathLeaks(page) {
  for (const sel of ['.doc-shelf-open .doc-shelf-item-main', '.recently-closed-item-main', '.recently-deleted-item-main']) {
    for (const el of await page.$$(`#doc-drawer-panel ${sel}`)) { if (await el.isVisible()) await el.hover().catch(() => {}); }
  }
  return page.evaluate((src) => {
    const re = new RegExp(src);
    const out = [];
    for (const el of document.querySelectorAll('#doc-drawer-panel .doc-shelf-item, #doc-drawer-panel .recently-closed-item, #doc-drawer-panel .recently-deleted-item')) {
      for (const n of [el, ...el.querySelectorAll('*')]) {
        for (const attr of ['title', 'aria-label']) { const v = n.getAttribute(attr); if (v && re.test(v)) out.push(`${attr}="${v}"`); }
      }
      if (re.test(el.textContent || '')) out.push(`text="${el.textContent.trim()}"`);
    }
    return out;
  }, PATHISH.source);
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
  push('Standup, 4 Nov', { source: 'capture', capture_id: 'cap_ol_1', path: '/srv/agent/.parley/captures/cap_ol_1/transcript.md' });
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

  // ── S1 + T1 ─────────────────────────────────────────────────────────
  await toList(page);
  const none = await separators(page);
  assert(none.closedRows === 0 && none.caption === null && none.lines.length === 0, `S1: open rows only — no caption, no line: ${JSON.stringify(none)}`);
  // The proxy only records a close for a doc it knew was open.
  await pollUntil(page, () => fetch('/api/parley/docs/shelf').then((r) => r.json()).then((x) => Object.keys(x.docs || {}).length === 3), null, { timeout: 8_000, label: 'S1: the shelf push did not land' });
  const row = page.locator('#doc-drawer-body .doc-shelf-open li.doc-shelf-item').first();
  await row.hover();
  await row.locator('.doc-shelf-item-close').click();
  await pollUntil(page, () => document.querySelectorAll('#doc-drawer-panel .recently-closed-item').length === 1, null, { timeout: 8_000, label: 'S1: the closed row did not appear' });
  const both = await separators(page);
  log(`S1 both groups ${JSON.stringify(both)}`);
  assert(both.lines.length === 1, `S1: exactly one line between the open and the closed rows, got ${JSON.stringify(both.lines)}`);
  assert(both.caption === 'Recently closed', `S1: the closed group is captioned, got ${both.caption}`);
  const leaks = await pathLeaks(page);
  assert(leaks.length === 0, `T1: rows must not carry filesystem paths: ${JSON.stringify(leaks)}`);
  // Closed only: clear the shelf.
  await page.click('#pin-drawer-clear');
  await pollUntil(page, () => document.querySelectorAll('#doc-drawer-panel .recently-closed-item').length === 3, null, { timeout: 8_000, label: 'S1: clear-all should close all three' });
  const closedOnly = await separators(page);
  log(`S1 closed only ${JSON.stringify(closedOnly)}`);
  assert(closedOnly.openRows === 0 && closedOnly.caption === 'Recently closed', `S1: closed only keeps the caption: ${JSON.stringify(closedOnly)}`);
  const strayAbove = await page.evaluate(() => {
    const sec = document.querySelector('#doc-drawer-panel .recently-closed');
    const cs = getComputedStyle(sec);
    return { hair: !!sec.querySelector('.doc-shelf-hairline'), border: parseFloat(cs.borderTopWidth) };
  });
  assert(!strayAbove.hair && strayAbove.border === 0, `S1: no line above the closed rows when nothing is open: ${JSON.stringify(strayAbove)}`);
  assert((await pathLeaks(page)).length === 0, 'T1: closed rows carry no path');
  log('S1 one separator, caption only with closed rows, no stray line; T1 no paths in rows ✓');
}
