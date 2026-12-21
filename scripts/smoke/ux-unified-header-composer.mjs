// Pins the web↔iPhone unification of the header, composer and empty chat
// (decided spec, 2026-12-16 — sections A1–A3, C1–C3, "Empty chat", H1).
//
//   H  One header row: drawer toggle (phone) · title · new chat · shelf.
//      No toolbar band, no brand / "Agent Portal" / version / "Connected"
//      text on screen. The shelf opens the right drawer. Badges: chat
//      unread on the drawer toggle, approvals on the shelf.
//   S  The status line is a visually-hidden live region at rest, and a
//      visible banner while the connection is lost.
//   C  Composer: + opens a menu (Photos & files, Record a meeting); no
//      shortcuts hint; the primary slot is the live-call button until
//      there is text, then Send; ONE options menu, its caret right of the
//      call button: the call style (Turn-based / Realtime when the box can
//      do both) and, in Advanced mode, Live transcription / Speak replies.
//   E  A new chat shows the empty screen (prompt + Record a meeting); a
//      message hides it.
//   K  Hotkey notation is the platform's (Ctrl off Apple, never "Win").
import { waitForReady, pollUntil, assert } from './lib.mjs';

export const NAME = 'ux-unified-header-composer';
export const DESCRIPTION = 'One-row header (toggle · title · new chat · shelf), lost-connection banner, + menu, call↔send slot, one options menu, empty-chat screen, platform hotkey notation';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

const CHAT = 'parley:ux-unify-a';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, {
    title: 'Kitchen renovation budget', source: 'parley', lastActiveAt: Date.now() - 60_000,
    messages: [
      { role: 'user', content: 'Where does the budget stand?', parley_id: 'u1', message_id: 'u1', timestamp: Date.now() / 1000 - 600 },
      { role: 'assistant', content: 'Committed so far: $32,550.', parley_id: 'a1', message_id: 'a1', timestamp: Date.now() / 1000 - 590 },
    ],
  });
  mock.addChat('parley:ux-unify-b', { title: 'Other chat', source: 'parley', lastActiveAt: Date.now() - 3_600_000, messages: [
    { role: 'user', content: 'hi', parley_id: 'u2', message_id: 'u2', timestamp: Date.now() / 1000 - 3600 },
  ] });
  mock.setUnread('parley:ux-unify-b', 2);
  mock.seedActivity({ id: 'act-ux-approval', chatId: CHAT, kind: 'approval', title: 'Approval needed', body: 'Run it?', createdAt: Date.now() / 1000 - 30, urgent: true, read: false, messageId: 'a1', resolved: null });
}

const visible = (id) => {
  const el = document.getElementById(id);
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden';
};

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  const mobile = await page.evaluate(() => innerWidth < 700);

  // ── H: one header row ──
  const header = await page.evaluate((visibleSrc) => {
    const visible = new Function(`return (${visibleSrc})`)();
    const h = document.querySelector('.header');
    const r = h.getBoundingClientRect();
    return {
      toolbar: !!document.querySelector('.toolbar'),
      brandText: /Agent Portal|Parley/i.test(h.innerText),
      versionInHeader: !!h.querySelector('#app-version'),
      height: r.height,
      newChat: visible('btn-new-chat-header'),
      shelf: visible('btn-right-drawer'),
      toggle: visible('sb-toggle-mobile'),
      lockInHeader: !!h.querySelector('.pocket-lock-btn, #btn-lock'),
      recordInHeader: !!document.getElementById('btn-capture-header'),
    };
  }, visible.toString());
  log(`header: ${JSON.stringify(header)}`);
  assert(!header.toolbar, 'H: the toolbar band must be gone');
  assert(!header.brandText, 'H: no brand / "Agent Portal" text in the header');
  assert(!header.versionInHeader, 'H: the version label belongs in About, not the header');
  assert(header.height <= 64, `H: the header is one row (≤64px), got ${header.height}`);
  // Desktop keeps the shelf as its rail; the header shelf button is a
  // phone thing (2026-12-16, his call: the header button beside the rail
  // was redundant there).
  assert(header.newChat, 'H: new chat is in the header');
  assert(header.shelf === mobile, `H: the header shelf button shows on phone only (rail on desktop); mobile=${mobile} shown=${header.shelf}`);
  assert(header.toggle === mobile, `H: the header drawer toggle shows on phone only (rail on desktop); mobile=${mobile} shown=${header.toggle}`);
  assert(!header.lockInHeader && !header.recordInHeader, 'H: lock and record left the header');
  const statusShown = await page.evaluate(() => {
    const s = document.getElementById('status');
    return { shown: s.classList.contains('shown'), w: s.getBoundingClientRect().width, text: s.textContent };
  });
  assert(!statusShown.shown && statusShown.w <= 1, `S: connected → the status is visually hidden (got ${JSON.stringify(statusShown)})`);
  log('H/S: one header row, no Connected text at rest ✓');

  // Badges: approvals on the shelf (phone: the header button; desktop: the
  // rail's Activity bell), chat unread on the drawer toggle.
  await pollUntil(page, (id) => {
    const b = document.getElementById(id);
    return b && !b.hidden && b.textContent === '1';
  }, mobile ? 'right-drawer-count' : 'activity-drawer-count-rail', { timeout: 8_000, label: 'H: the shelf badge should count the 1 pending approval' });
  await pollUntil(page, () => {
    const b = document.getElementById('chat-unread-count');
    return b && !b.hidden && Number(b.textContent) >= 2;
  }, undefined, { timeout: 8_000, label: 'H: the drawer-toggle badge should carry chat unread' });
  log('H: shelf = approvals, drawer toggle = chat unread ✓');

  // Shelf opens the right drawer (phone: the header button; desktop: a rail tab).
  const shelfBtn = mobile ? '#btn-right-drawer' : '#btn-activity-drawer-rail';
  await page.click(shelfBtn);
  await pollUntil(page, () => document.getElementById('pin-drawer')?.classList.contains('expanded'), undefined,
    { timeout: 4_000, label: 'H: the shelf button should open the right drawer' });
  // Close it again: on phone widths the shelf is a sheet over the header, closed with its Done button (as on
  // the iPhone); on desktop the shelf button toggles it.
  const sheetDone = await page.evaluate(() => {
    const d = document.getElementById('right-drawer-done');
    return !!d && d.getBoundingClientRect().width > 0 && getComputedStyle(d).display !== 'none';
  });
  if (sheetDone) await page.click('#right-drawer-done');
  else await page.click(shelfBtn).catch(() => {});
  await pollUntil(page, () => !document.getElementById('pin-drawer')?.classList.contains('expanded'), undefined,
    { timeout: 4_000, label: sheetDone ? 'H: Done should close the phone shelf sheet' : 'H: the rail tab should close the right drawer again' });
  log('H: shelf toggles the right drawer ✓');

  // ── E: new chat → empty screen ──
  await page.click('#btn-new-chat-header');
  await pollUntil(page, () => {
    const e = document.getElementById('empty-chat');
    return e && !e.hidden && /What.s on your mind\?/.test(e.textContent || '');
  }, undefined, { timeout: 6_000, label: 'E: a new chat should show the empty screen' });
  const rec = await page.evaluate(() => {
    const b = document.getElementById('empty-chat-record');
    const r = b.getBoundingClientRect();
    return { h: r.height, text: b.textContent.trim(), hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('#empty-chat-record') === b };
  });
  assert(rec.h >= 44 && /Record a meeting/.test(rec.text) && rec.hit, `E: a ≥44px, clickable Record a meeting button (got ${JSON.stringify(rec)})`);
  log('E: empty screen with Record a meeting ✓');

  // ── C: composer ──
  const comp = await page.evaluate((visibleSrc) => {
    const visible = new Function(`return (${visibleSrc})`)();
    return {
      hint: !!document.getElementById('composer-hotkeys-hint'),
      micMenu: !!document.getElementById('btn-mic-mode'),
      call: visible('btn-call'), send: visible('composer-send'), mic: visible('btn-mic'),
    };
  }, visible.toString());
  assert(!comp.hint, 'C: the composer has no keyboard-shortcuts hint');
  assert(!comp.micMenu, 'C: the mic has no menu of its own (one options menu)');
  assert(comp.call && !comp.send && comp.mic, `C: empty composer shows mic + call, not send (${JSON.stringify(comp)})`);

  await page.click('#btn-plus');
  await pollUntil(page, () => !document.getElementById('plus-menu')?.hidden, undefined, { timeout: 3_000, label: 'C: + should open its menu' });
  const plus = await page.evaluate(() => Array.from(document.querySelectorAll('#plus-menu [role="menuitem"]'))
    .filter((b) => b.getBoundingClientRect().height > 0).map((b) => b.textContent.trim()));
  log(`+ menu: ${JSON.stringify(plus)}`);
  assert(plus.includes('Photos & files') && plus.includes('Record a meeting'), `C: + menu items (got ${JSON.stringify(plus)})`);
  assert(plus.includes('Camera'), `C: Camera is offered on desktop (photo dialog) and touch (OS camera) (mobile=${mobile}, items=${JSON.stringify(plus)})`);
  await page.keyboard.press('Escape');
  await pollUntil(page, () => document.getElementById('plus-menu')?.hidden, undefined, { timeout: 3_000, label: 'C: Esc should close the + menu' });

  await page.fill('#composer-input', 'hello there');
  await pollUntil(page, () => {
    const vis = (id) => { const el = document.getElementById(id); return !!el && getComputedStyle(el).display !== 'none'; };
    return vis('composer-send') && !vis('btn-call');
  }, undefined, { timeout: 3_000, label: 'C: typing should turn the call button into Send' });
  await page.fill('#composer-input', '');
  await page.evaluate(() => document.getElementById('composer-input')?.dispatchEvent(new Event('input', { bubbles: true })));
  await pollUntil(page, () => getComputedStyle(document.getElementById('btn-call')).display !== 'none', undefined,
    { timeout: 3_000, label: 'C: clearing should bring the call button back' });
  log('C: + menu, call ↔ send ✓');

  // Advanced mode, so the menu has rows on a box with one call style.
  await page.evaluate(() => {
    localStorage.setItem('parley.settings.advanced', '1');
    const t = document.getElementById('settings-advanced-toggle');
    if (t) { t.checked = true; t.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await pollUntil(page, () => document.querySelector('.call-mode-wrap')?.dataset.empty === '0', undefined, { timeout: 3_000, label: 'C: Advanced mode should give the options menu rows' });
  await page.click('#btn-call-mode');
  await pollUntil(page, () => !document.getElementById('call-mode-menu')?.hidden, undefined, { timeout: 3_000, label: 'C: the chevron should open the options menu' });
  const labels = await page.evaluate(() => Array.from(document.querySelectorAll('#call-mode-menu .mic-toggle-label')).filter((e) => !e.closest('[hidden]')).map((e) => e.textContent.trim()));
  // Box round 1: Turn-based / Realtime (callStyle.ts); Live transcription
  // and Speak replies are Advanced. No Streaming / Duplex / Live dictation.
  assert(labels.includes('Live transcription') && labels.includes('Speak replies'),
    `C: one options menu with Live transcription / Speak replies (got ${JSON.stringify(labels)})`);
  assert(!labels.includes('Streaming') && !labels.includes('Duplex') && !labels.includes('Live dictation'), `C: the old names are gone (got ${JSON.stringify(labels)})`);
  await page.keyboard.press('Escape');
  await pollUntil(page, () => document.getElementById('call-mode-menu')?.hidden, undefined, { timeout: 3_000, label: 'C: Esc should close the options menu' });
  await page.evaluate(() => {
    localStorage.setItem('parley.settings.advanced', '0');
    const t = document.getElementById('settings-advanced-toggle');
    if (t) { t.checked = false; t.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  log('C: one options menu with distinct names ✓');

  // ── K: notation ── (headless Linux: Ctrl, never Win/⌘)
  const k = await page.evaluate(() => ({
    apple: /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || ''),
    labels: ['btn-new-chat-header', 'btn-call', 'sb-toggle', 'btn-right-drawer'].map((id) => document.getElementById(id)?.getAttribute('aria-label') || ''),
  }));
  for (const l of k.labels) assert(!/\bWin\b/.test(l), `K: "${l}" must not say Win`);
  if (!k.apple) {
    assert(k.labels.some((l) => /Ctrl\+Shift\+O/.test(l)), `K: off Apple, New chat reads Ctrl+Shift+O (got ${JSON.stringify(k.labels)})`);
    assert(!k.labels.some((l) => /⌘/.test(l)), `K: off Apple, no ⌘ glyphs (got ${JSON.stringify(k.labels)})`);
  }
  log('K: platform notation ✓');

  // E: a sent message ends the empty state.
  await page.fill('#composer-input', 'first message');
  await page.click('#composer-send');
  await pollUntil(page, () => document.getElementById('empty-chat')?.hidden === true, undefined,
    { timeout: 6_000, label: 'E: the empty screen should go once the chat has a message' });
  log('E: a message hides the empty screen ✓');

  // ── S: lost connection → banner ──
  mock.setStreamOutage(true);
  await pollUntil(page, () => {
    const s = document.getElementById('status');
    return s.classList.contains('shown') && s.getBoundingClientRect().height > 10;
  }, undefined, { timeout: 10_000, label: 'S: a lost connection should show the banner' });
  log(`S: banner "${await page.textContent('#status-text')}" while the stream is down ✓`);
  mock.setStreamOutage(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await pollUntil(page, () => !document.getElementById('status').classList.contains('shown'), undefined,
    { timeout: 15_000, label: 'S: reconnecting should hide the banner again' });
  log('S: banner hides on reconnect ✓');
}
