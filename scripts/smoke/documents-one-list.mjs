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
//       second line 14 px lower); no stray line with no open rows, no
//       closed rows, or neither
//   C1  three collapsible groups with one header component: "Open (n)",
//       "Recently closed (n)", "Recently Deleted (n)"; defaults Open and
//       Recently closed expanded, Recently Deleted collapsed; a group with
//       no rows has no header
//   C2  toggle by click and by keyboard (Enter, Space) with aria-expanded
//       and aria-controls; the state survives a reload
//   C3  with Open collapsed, ⌘⌥2 still opens the second open document, and
//       ⌘1 from its reader returns to the list (drawer stays open)
//   T1  no row's title, tooltip or label carries a filesystem path
//       (/home/…, a .md path, a cap_ id) — open, closed and deleted rows

import { waitForReady, assert, pollUntil, waitOpenDocs, openDrawerTab, openDocTitles } from './lib.mjs';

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
    caption: root.querySelector('.recently-closed .doc-group-label')?.textContent?.trim() || null,
    headers: Array.from(root.querySelectorAll('.doc-group-toggle')).filter((b) => b.getBoundingClientRect().width > 0).map((b) => ({ label: b.querySelector('.doc-group-label')?.textContent?.trim(), expanded: b.getAttribute('aria-expanded'), controls: b.getAttribute('aria-controls'), controlled: !!document.getElementById(b.getAttribute('aria-controls') || '') })),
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
  assert(none.closedRows === 0 && none.caption === null && none.lines.length === 0, `S1: open rows only — no closed header, no line: ${JSON.stringify(none)}`);
  assert(none.headers[0]?.label === 'Open (3)' && !none.headers.some((h) => /^Recently closed/.test(h.label)), `C1: an Open header and no Recently closed header while nothing was closed, got ${JSON.stringify(none.headers)}`);
  // The proxy only records a close for a doc it knew was open.
  await pollUntil(page, () => fetch('/api/parley/docs/shelf').then((r) => r.json()).then((x) => Object.keys(x.docs || {}).length === 3), null, { timeout: 8_000, label: 'S1: the shelf push did not land' });
  const row = page.locator('#doc-drawer-body .doc-shelf-open li.doc-shelf-item').first();
  await row.hover();
  await row.locator('.doc-shelf-item-close').click();
  await pollUntil(page, () => document.querySelectorAll('#doc-drawer-panel .recently-closed-item').length === 1, null, { timeout: 8_000, label: 'S1: the closed row did not appear' });
  const both = await separators(page);
  log(`S1 both groups ${JSON.stringify(both)}`);
  assert(both.lines.length === 1, `S1: exactly one line between the open and the closed rows, got ${JSON.stringify(both.lines)}`);
  assert(both.caption === 'Recently closed (1)', `C1: the closed group has its header, got ${both.caption}`);
  await pollUntil(page, () => !document.querySelector('#doc-drawer-panel .recently-deleted')?.hidden, null, { timeout: 6_000, label: 'C1: the deleted group did not show' });
  const hdrs = (await separators(page)).headers;
  log(`C1 headers ${JSON.stringify(hdrs)}`);
  assert(hdrs.map((h) => `${h.label}:${h.expanded}`).join('|') === 'Open (2):true|Recently closed (1):true|Recently Deleted (1):false', `C1: three headers with their default states, got ${JSON.stringify(hdrs)}`);
  assert(hdrs.every((h) => h.controlled), `C1: every header controls a list by id: ${JSON.stringify(hdrs)}`);

  // ── C2 — click and keyboard; persistence ────────────────────────────
  const hdr = (label) => page.locator('#doc-drawer-panel .doc-group-toggle', { hasText: label });
  const listShown = (label) => page.evaluate((l) => { const b = Array.from(document.querySelectorAll('#doc-drawer-panel .doc-group-toggle')).find((x) => x.textContent.includes(l)); const ul = document.getElementById(b.getAttribute('aria-controls')); return { expanded: b.getAttribute('aria-expanded'), hidden: ul.hidden, visible: ul.getBoundingClientRect().height > 0 }; }, label);
  await hdr('Open (').click();
  await pollUntil(page, () => { const b = document.querySelector('#doc-drawer-panel .doc-group-open .doc-group-toggle'); return b.getAttribute('aria-expanded') === 'false' && document.getElementById(b.getAttribute('aria-controls')).hidden; }, null, { timeout: 3_000, label: 'C2: click did not collapse Open' });
  await hdr('Recently closed').focus();
  await page.keyboard.press('Enter');
  await pollUntil(page, () => document.querySelector('#doc-drawer-panel .recently-closed .doc-group-toggle').getAttribute('aria-expanded') === 'false', null, { timeout: 3_000, label: 'C2: Enter did not collapse Recently closed' });
  await page.keyboard.press('Space');
  await pollUntil(page, () => document.querySelector('#doc-drawer-panel .recently-closed .doc-group-toggle').getAttribute('aria-expanded') === 'true', null, { timeout: 3_000, label: 'C2: Space did not expand Recently closed' });
  await hdr('Recently Deleted').focus();
  await page.keyboard.press('Space');
  const del = await listShown('Recently Deleted');
  assert(del.expanded === 'true' && !del.hidden && del.visible, `C2: Space should expand Recently Deleted: ${JSON.stringify(del)}`);
  await page.reload({ waitUntil: 'load' });
  await waitForReady(page);
  // (The mock replays its doc_show envelopes on reconnect, which can
  // re-open the closed doc; the group STATES are what this checks.)
  await pollUntil(page, () => { try { return (JSON.parse(localStorage.getItem('parley.docs.v2') || '{}').docs || []).length >= 2; } catch { return false; } }, null, { timeout: 8_000, label: 'C2: docs did not come back after reload' });
  await openDrawerTab(page, 'doc');
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-panel .doc-group-open .doc-group-toggle') && !document.querySelector('#doc-drawer-panel .recently-deleted')?.hidden, null, { timeout: 8_000, label: 'C2: groups did not render after reload' });
  const afterReload = (await separators(page)).headers.map((h) => `${h.label.replace(/ \(\d+\)$/, '')}:${h.expanded}`).join('|');
  assert(/^Open:false\|(Recently closed:true\|)?Recently Deleted:true$/.test(afterReload), `C2: group states must survive a reload, got ${afterReload}`);
  log('C2 click / Enter / Space toggle; states survive a reload ✓');

  // ── C3 — keys with Open collapsed ───────────────────────────────────
  await page.evaluate(() => document.getElementById('composer-input')?.focus());
  await page.keyboard.press('Control+Alt+Digit2');
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-drawer-header'), null, { timeout: 4_000, label: 'C3: ⌘⌥2 must open the second document with Open collapsed' });
  const second = await page.evaluate(() => document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent?.trim());
  const order2 = await openDocTitles(page);
  assert(second === order2[1], `C3: ⌘⌥2 opened "${second}", expected "${order2[1]}"`);
  await page.keyboard.press('Control+Digit1');
  await pollUntil(page, () => document.body.classList.contains('pin-drawer-open') && !!document.querySelector('#doc-drawer-panel .doc-group-open') && !document.querySelector('#doc-drawer-body .doc-drawer-header'), null, { timeout: 4_000, label: 'C3: ⌘1 from the reader must return to the list' });
  const stillCollapsed = await page.evaluate(() => document.querySelector('#doc-drawer-panel .doc-group-open .doc-group-toggle').getAttribute('aria-expanded'));
  assert(stillCollapsed === 'false', 'C3: opening a document from a collapsed group does not expand it');
  await hdr('Open (').click();   // expanded again for the rest
  log('C3 ⌘⌥2 works with Open collapsed; ⌘1 returns to the list ✓');
  const leaks = await pathLeaks(page);
  assert(leaks.length === 0, `T1: rows must not carry filesystem paths: ${JSON.stringify(leaks)}`);
  // Closed only: clear the shelf.
  await page.click('#pin-drawer-clear');
  await pollUntil(page, () => document.querySelectorAll('#doc-drawer-panel .recently-closed-item').length === 3, null, { timeout: 8_000, label: 'S1: clear-all should close all three' });
  const closedOnly = await separators(page);
  log(`S1 closed only ${JSON.stringify(closedOnly)}`);
  assert(closedOnly.openRows === 0 && closedOnly.caption === 'Recently closed (3)', `S1: closed only keeps its header: ${JSON.stringify(closedOnly)}`);
  assert(!closedOnly.headers.some((h) => /^Open/.test(h.label)), `C1: no Open header with nothing open: ${JSON.stringify(closedOnly.headers)}`);
  const strayAbove = await page.evaluate(() => {
    const sec = document.querySelector('#doc-drawer-panel .recently-closed');
    const cs = getComputedStyle(sec);
    return { hair: !!sec.querySelector('.doc-shelf-hairline, [role="separator"]'), border: parseFloat(cs.borderTopWidth) };
  });
  assert(!strayAbove.hair && strayAbove.border === 0, `S1: no line above the closed rows when nothing is open: ${JSON.stringify(strayAbove)}`);
  assert((await pathLeaks(page)).length === 0, 'T1: closed rows carry no path');
  log('S1 one separator, no stray line; C1 no header for an empty group; T1 no paths in rows ✓');
}
