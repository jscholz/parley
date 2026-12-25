// Right drawer without a rail (2026-12-25, the approved "Revised A" mock):
// ONE toggle at the far right of the chat header; a tab row inside the
// panel (Documents · Saved · Activity); the Documents tab is one list
// with the open documents first.
//
//   R1  closed: nothing on the right edge (no rail, no reserved padding),
//       the header toggle is present at the far right, aria-expanded=false
//   R2  the toggle opens on the remembered tab, pressed + aria-expanded
//   R3  ⌃⇧A (⌘⇧A on a Mac) closes in ONE press from Saved, from Activity
//       and from a document reader, and reopens where it was
//   R4  ⌃1 / ⌃2 / ⌃3 go to Documents / Saved / Activity from closed and
//       from open; the key of the tab on screen leaves it open (go-to)
//   R5  Documents list (⌘1 inside a reader returns to it, focus kept in
//       the drawer): open documents first, in insertion order, with an
//       open dot and their ⌃⌥n hint; ⌃⌥2 switches to the second; back
//       returns to the list; × closes one
//   R6  keyboard only: Tab to the header toggle, Enter opens, Tab into the
//       tab row, arrow keys move across tabs
//   R7  attention: a pending approval puts the dot on the closed toggle
//       and the toggle opens on Activity (whatever tab was remembered),
//       whose tab carries the red count

import { waitForReady, assert, pollUntil, openDrawerTab } from './lib.mjs';

export const NAME = 'right-drawer-header-toggle';
export const DESCRIPTION = 'Right drawer: header toggle (no rail), ⌘⇧A toggles from any tab/reader, ⌘1/2/3 go to tabs, one Documents list with open docs first, keyboard path, attention opens on Activity';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:right-drawer-toggle';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, {
    title: 'Drawer toggle',
    messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_rdt_seed', timestamp: Date.now() / 1000 - 60 }],
    lastActiveAt: Date.now(),
  });
}

const state = (page) => page.evaluate(() => {
  const sel = Array.from(document.querySelectorAll('.right-drawer-rail-buttons [role="tab"]'))
    .find((t) => t.getAttribute('aria-selected') === 'true');
  const btn = document.getElementById('btn-right-drawer');
  return {
    open: document.body.classList.contains('pin-drawer-open'),
    collapsed: !!document.getElementById('pin-drawer')?.classList.contains('collapsed'),
    tab: sel?.dataset.rightPanel || null,
    expanded: btn?.getAttribute('aria-expanded'),
    reader: !!document.querySelector('#doc-drawer-panel:not([hidden]) #doc-drawer-body:not([hidden]) .doc-drawer-header'),
    list: !!document.querySelector('#doc-drawer-panel:not([hidden]) .doc-shelf-open'),
    readerTitle: document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent?.trim() || null,
  };
});

/** Poll until the drawer reports open/closed (and optionally a tab). */
const until = (page, want, label) => pollUntil(page, (w) => {
  const sel = Array.from(document.querySelectorAll('.right-drawer-rail-buttons [role="tab"]'))
    .find((t) => t.getAttribute('aria-selected') === 'true');
  const open = document.body.classList.contains('pin-drawer-open');
  const collapsed = !!document.getElementById('pin-drawer')?.classList.contains('collapsed');
  if (w.open !== undefined && (open !== w.open || collapsed === w.open)) return false;
  if (w.tab && sel?.dataset.rightPanel !== w.tab) return false;
  if (w.reader && !document.querySelector('#doc-drawer-panel:not([hidden]) .doc-drawer-header')) return false;
  if (w.list && !document.querySelector('#doc-drawer-panel:not([hidden]) .doc-shelf-open')) return false;
  if (w.readerTitle && document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent?.trim() !== w.readerTitle) return false;
  return true;
}, want, { timeout: 4_000, label });

export default async function run({ page, log, mock }) {
  await waitForReady(page);

  // ── R1 — closed: nothing on the right edge ──────────────────────────
  await until(page, { open: false }, 'R1: drawer should boot closed');
  const r1 = await page.evaluate(() => {
    const drawer = document.getElementById('pin-drawer');
    const rect = drawer.getBoundingClientRect();
    const btn = document.getElementById('btn-right-drawer');
    const b = btn.getBoundingClientRect();
    const edge = document.elementFromPoint(window.innerWidth - 4, Math.round(window.innerHeight / 2));
    return {
      drawerWidth: rect.width,
      drawerVisibility: getComputedStyle(drawer).visibility,
      bodyPadRight: parseFloat(getComputedStyle(document.body).paddingRight),
      edgeInDrawer: !!edge?.closest('#pin-drawer'),
      btnVisible: b.width > 0 && b.height > 0 && getComputedStyle(btn).display !== 'none',
      btnRightGap: window.innerWidth - b.right,
      header: document.querySelector('.header').getBoundingClientRect().right,
      railButtonsLeft: document.querySelectorAll('#doc-rail-tabs, .doc-rail-tab').length,
      expanded: btn.getAttribute('aria-expanded'),
    };
  });
  log(`R1 ${JSON.stringify(r1)}`);
  assert(r1.drawerWidth === 0 || r1.drawerVisibility === 'hidden', `R1: closed drawer must take no space on the right edge: ${JSON.stringify(r1)}`);
  assert(r1.bodyPadRight === 0, `R1: no padding reserved for a rail, got ${r1.bodyPadRight}px`);
  assert(!r1.edgeInDrawer, 'R1: the right edge must not hit the drawer');
  assert(r1.railButtonsLeft === 0, 'R1: no per-document rail tabs may remain');
  assert(r1.btnVisible && r1.btnRightGap < 24, `R1: header toggle must be visible at the far right, gap ${r1.btnRightGap}px`);
  assert(r1.expanded === 'false', 'R1: toggle aria-expanded=false while closed');
  log('R1 closed: nothing on the right edge, toggle at far right ✓');

  // ── R2 — the toggle opens on the remembered tab ─────────────────────
  await page.click('#btn-right-drawer');
  await until(page, { open: true }, 'R2: toggle did not open the drawer');
  const r2 = await state(page);
  assert(r2.expanded === 'true', 'R2: aria-expanded=true while open');
  const pressed = await page.evaluate(() => document.getElementById('btn-right-drawer').classList.contains('pressed'));
  assert(pressed, 'R2: toggle must show its pressed state while open');
  await openDrawerTab(page, 'activity');
  await until(page, { open: true, tab: 'activity' }, 'R2: Activity tab click');
  await page.click('#btn-right-drawer');
  await until(page, { open: false }, 'R2: toggle did not close');
  await page.click('#btn-right-drawer');
  await until(page, { open: true, tab: 'activity' }, 'R2: toggle must reopen on the remembered tab (Activity)');
  log('R2 toggle opens on the remembered tab, pressed + aria-expanded ✓');

  // ── R3 — ⌃⇧A closes in one press from Saved / Activity / reader ─────
  await page.evaluate(() => document.getElementById('composer-input')?.focus());
  for (const tab of ['activity', 'pins']) {
    await page.click(tab === 'pins' ? '#btn-pin-drawer-rail' : '#btn-activity-drawer-rail');
    await until(page, { open: true, tab }, `R3: ${tab} tab`);
    await page.evaluate(() => document.getElementById('composer-input')?.focus());
    await page.keyboard.press('Control+Shift+A');
    await until(page, { open: false }, `R3: ⌃⇧A must close from ${tab} in one press`);
    await page.keyboard.press('Control+Shift+A');
    await until(page, { open: true, tab }, `R3: ⌃⇧A must reopen on ${tab}`);
  }
  const push = (title, path) => mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title, content: `# ${title}\n\n${title.toUpperCase()}-MARK`, format: 'markdown', path, displayed_at: Date.now() });
  push('Alpha notes', '/w/alpha.md');
  push('Bravo plan', '/w/bravo.md');
  push('Charlie brief', '/w/charlie.md');
  await until(page, { open: true, tab: 'doc', reader: true, readerTitle: 'Charlie brief' }, 'R3: an agent push must open the reader on that document');
  await page.keyboard.press('Control+Shift+A');
  await until(page, { open: false }, 'R3: ⌃⇧A must close from a document reader in one press');
  await page.keyboard.press('Control+Shift+A');
  await until(page, { open: true, tab: 'doc', reader: true, readerTitle: 'Charlie brief' }, 'R3: ⌃⇧A must reopen on the reader');
  log('R3 ⌃⇧A toggles from Saved, Activity and a reader in one press, reopens where it was ✓');

  // ── R4 — ⌃1 / ⌃2 / ⌃3 go to tabs ────────────────────────────────────
  await page.keyboard.press('Control+Shift+A');
  await until(page, { open: false }, 'R4: close first');
  await page.keyboard.press('Control+Digit2');
  await until(page, { open: true, tab: 'pins' }, 'R4: ⌃2 from closed must open Saved');
  await page.keyboard.press('Control+Digit2');
  await page.waitForTimeout(250);
  await until(page, { open: true, tab: 'pins' }, 'R4: ⌃2 on Saved must leave it open (go-to, not toggle)');
  await page.keyboard.press('Control+Digit3');
  await until(page, { open: true, tab: 'activity' }, 'R4: ⌃3 from open must go to Activity');
  await page.keyboard.press('Control+Digit1');
  await until(page, { open: true, tab: 'doc', list: true }, 'R4: ⌃1 from Activity must show the Documents list');
  await page.keyboard.press('Control+Digit1');
  await page.waitForTimeout(250);
  await until(page, { open: true, tab: 'doc', list: true }, 'R4: ⌃1 on Documents must leave it open');
  await page.keyboard.press('Control+Shift+A');
  await until(page, { open: false }, 'R4: close');
  await page.keyboard.press('Control+Digit3');
  await until(page, { open: true, tab: 'activity' }, 'R4: ⌃3 from closed must open Activity');
  await page.keyboard.press('Control+Shift+A');
  await until(page, { open: false }, 'R4: close');
  await page.keyboard.press('Control+Digit1');
  await until(page, { open: true, tab: 'doc' }, 'R4: ⌃1 from closed must open Documents');
  log('R4 ⌃1/⌃2/⌃3 go to each tab from closed and open; same key leaves it open ✓');

  // ── R5 — one Documents list, open docs first ────────────────────────
  await openDrawerTab(page, 'doc');   // reader or list → the list
  await until(page, { open: true, tab: 'doc', list: true }, 'R5: Documents tab must show the list');
  const rows = await page.evaluate(() => Array.from(document.querySelectorAll('.doc-shelf-open li.doc-shelf-item')).map((li) => ({
    title: li.querySelector('.doc-shelf-item-title')?.textContent?.trim(),
    dot: !!li.querySelector('.doc-shelf-open-dot'),
    key: li.querySelector('.doc-shelf-item-key')?.textContent?.trim() || '',
  })));
  log(`R5 rows ${JSON.stringify(rows)}`);
  assert(rows.map((r) => r.title).join('|') === 'Alpha notes|Bravo plan|Charlie brief', `R5: open documents in insertion order, got ${rows.map((r) => r.title).join('|')}`);
  assert(rows.every((r) => r.dot), 'R5: every open row carries the open dot');
  assert(rows.map((r) => r.key.replace(/\s/g, '')).join('|') === 'Ctrl+Alt+1|Ctrl+Alt+2|Ctrl+Alt+3', `R5: key hints, got ${rows.map((r) => r.key).join('|')}`);
  const noGroups = await page.evaluate(() => !document.querySelector('.doc-shelf-group, .doc-shelf-seg, .doc-shelf-toolbar'));
  assert(noGroups, 'R5: one list — no Kind/Recent groups or toolbar');
  await page.keyboard.press('Control+Alt+Digit2');
  await until(page, { open: true, tab: 'doc', reader: true, readerTitle: 'Bravo plan' }, 'R5: ⌃⌥2 must switch to the second document');
  await page.click('#doc-drawer-body .doc-drawer-back');
  await until(page, { open: true, tab: 'doc', list: true }, 'R5: back must return to the Documents list');
  // ⌘1 / Ctrl+1 inside a document goes to the Documents root (the list),
  // like a click on the Documents tab; the drawer stays open and focus
  // lands somewhere sensible, never on <body>.
  await page.click('#doc-drawer-body .doc-shelf-open li.doc-shelf-item:nth-child(1) .doc-shelf-item-main');
  await until(page, { open: true, tab: 'doc', reader: true }, 'R5: a row click must open its reader');
  await page.keyboard.press('Control+Digit1');
  await until(page, { open: true, tab: 'doc', list: true }, 'R5: Ctrl+1 from a reader must return to the Documents list');
  const focusAfter = await page.evaluate(() => { const a = document.activeElement; return { body: a === document.body || !a, id: a?.id || '', inPanel: !!a?.closest?.('#pin-drawer') }; });
  assert(!focusAfter.body && focusAfter.inPanel, `R5: focus after Ctrl+1 must be in the drawer (tab or list), got ${JSON.stringify(focusAfter)}`);
  const first = page.locator('.doc-shelf-open li.doc-shelf-item').first();
  await first.hover();
  await first.locator('.doc-shelf-item-close').click();
  await pollUntil(page, () => Array.from(document.querySelectorAll('.doc-shelf-open li.doc-shelf-item .doc-shelf-item-title')).map((t) => t.textContent.trim()).join('|') === 'Bravo plan|Charlie brief',
    null, { timeout: 4_000, label: 'R5: × must close the first open document' });
  log('R5 open docs first with dot + hint, ⌃⌥2 switches, back to list, × closes ✓');

  // ── R6 — keyboard only ──────────────────────────────────────────────
  await page.keyboard.press('Control+Shift+A');
  await until(page, { open: false }, 'R6: close first');
  await page.focus('#btn-new-chat-header');
  await page.keyboard.press('Tab');
  const focused = await page.evaluate(() => document.activeElement?.id);
  assert(focused === 'btn-right-drawer', `R6: Tab from New chat must reach the drawer toggle, got ${focused}`);
  await page.keyboard.press('Enter');
  await until(page, { open: true }, 'R6: Enter on the toggle must open the drawer');
  const startTab = (await state(page)).tab;
  await page.keyboard.press('Tab');
  await pollUntil(page, () => document.activeElement?.getAttribute('role') === 'tab' && document.activeElement.getAttribute('aria-selected') === 'true',
    null, { timeout: 3_000, label: 'R6: Tab after the toggle must land on the selected tab' });
  const order = ['doc', 'pins', 'activity'];
  const next = order[(order.indexOf(startTab) + 1) % 3];
  await page.keyboard.press('ArrowRight');
  await until(page, { open: true, tab: next }, `R6: ArrowRight must move to ${next}`);
  const focusFollows = await page.evaluate(() => document.activeElement?.dataset?.rightPanel);
  assert(focusFollows === next, `R6: focus must follow the selected tab, got ${focusFollows}`);
  await page.keyboard.press('ArrowLeft');
  await until(page, { open: true, tab: startTab }, 'R6: ArrowLeft must move back');
  log('R6 keyboard: Tab → toggle, Enter opens, Tab into tabs, arrows move ✓');

  // ── R7 — attention ──────────────────────────────────────────────────
  await page.click('#btn-pin-drawer-rail');
  await until(page, { open: true, tab: 'pins' }, 'R7: remember Saved');
  await page.click('#btn-right-drawer');
  await until(page, { open: false }, 'R7: close');
  mock.pushEnvelope({
    type: 'notification', chat_id: CHAT, kind: 'approval',
    content: '⚠️ Dangerous command requires approval:\n\nprintf right-drawer\n\nReason: drawer smoke\nReply /approve to execute, /approve session to approve this pattern for the session, or /deny to cancel.',
    parley_id: 'notif_rdt_approval', urgent: true,
  });
  await pollUntil(page, () => {
    const b = document.getElementById('right-drawer-count');
    return !!b && !b.hidden && getComputedStyle(b).display !== 'none' && b.getBoundingClientRect().width > 0;
  }, null, { timeout: 5_000, label: 'R7: the closed toggle must show the attention dot' });
  const label = await page.evaluate(() => document.getElementById('btn-right-drawer').getAttribute('aria-label'));
  assert(/approval/.test(label || ''), `R7: toggle's name must mention the approval, got ${label}`);
  await page.click('#btn-right-drawer');
  await until(page, { open: true, tab: 'activity' }, 'R7: with an approval pending the toggle must open on Activity');
  const count = await page.evaluate(() => {
    const b = document.getElementById('activity-drawer-count-rail');
    return { hidden: b.hidden, text: b.textContent.trim(), urgent: b.classList.contains('urgent') };
  });
  assert(!count.hidden && count.text === '1' && count.urgent, `R7: Activity tab must carry the red count: ${JSON.stringify(count)}`);
  const savedCount = await page.evaluate(() => document.querySelector('#btn-pin-drawer-rail .pin-count-banner')?.hidden !== false);
  assert(savedCount, 'R7: Saved never shows a badge');
  log('R7 approval → dot on the toggle, opens on Activity with its red count ✓');
}
