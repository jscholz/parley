// Regression gate for the Cmd+/ (or Ctrl+/) hotkey help modal.
//
// Pure UI: dispatch a keyboard event, assert the <dialog> opens with
// the expected categorical structure, escape closes it. No backend.

import { waitForReady, assert } from './lib.mjs';

export const NAME = 'hotkeys-help-popup';
export const DESCRIPTION = 'Cmd+/ opens the keyboard-shortcut reference modal';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export default async function run({ page, log }) {
  await waitForReady(page);

  // Fire the open shortcut at the document level — the listener is
  // wired in main.ts via hotkeysHelp.init(). Use Meta on the test
  // platform unconditionally; the impl listens on both Meta-only (mac)
  // and Ctrl-only (other) so either lands as long as one modifier is
  // exclusive.
  const isMac = await page.evaluate(() =>
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || ''));
  const modifier = isMac ? 'Meta' : 'Control';
  log(`platform=${isMac ? 'mac' : 'other'}; sending ${modifier}+/`);

  await page.keyboard.down(modifier);
  await page.keyboard.press('/');
  await page.keyboard.up(modifier);

  // Wait for the dialog. Playwright treats <dialog open> as visible.
  await page.waitForSelector('dialog.hotkeys-help-dialog[open]', {
    state: 'visible', timeout: 3_000,
  });
  log('dialog opened ✓');

  // Snapshot structure: at least the named categories the user expects
  // to find, and at least a handful of binding rows total.
  const snapshot = await page.evaluate(() => {
    const dlg = document.querySelector('dialog.hotkeys-help-dialog');
    if (!dlg) return null;
    return {
      open: dlg.open,
      headings: Array.from(dlg.querySelectorAll('.hotkeys-help-section h3'))
        .map(h => h.textContent?.trim() || ''),
      rowCount: dlg.querySelectorAll('.hotkeys-help-row').length,
      hasComposerEnter: !!Array.from(dlg.querySelectorAll('.hotkeys-help-row')).find(
        r => /Send message/i.test(r.textContent || ''),
      ),
      hasSlashSlash: !!Array.from(dlg.querySelectorAll('.hotkeys-help-row')).find(
        r => /Open slash-command popover/i.test(r.textContent || ''),
      ),
      hasMessageNav: !!Array.from(dlg.querySelectorAll('.hotkeys-help-row')).find(
        r => /highlight the most recent message/i.test(r.textContent || ''),
      ),
      // 2026-11-07: ⌘⇧A became Artifacts; Activity moved to ⌘⇧E (retired 2026-12-26: tabs have only ⌘1/2/3).
      // 2026-12-16: the shelf is "Documents · Saved · Activity" everywhere (Pins → Saved 2026-12-18).
      // 2026-12-25: no rail — ⌘⇧A toggles the right drawer; ⌘3 goes to Activity.
      hasActivityDrawer: !!Array.from(dlg.querySelectorAll('.hotkeys-help-row')).find(
        // One configurable binding per row now; "Cmd" prints ⌘ on mac and
        // "Ctrl" elsewhere (headless Linux here), so match the Shift+key tail.
        r => /Toggle the right drawer/i.test(r.textContent || '') && /⇧A|Shift\+A/.test(r.textContent || ''),
      ) && !!Array.from(dlg.querySelectorAll('.hotkeys-help-row')).find(
        r => /Go to Activity/i.test(r.textContent || '') && /3/.test(r.textContent || '') && !/⇧E|Shift\+E/.test(r.textContent || ''),
      ) && !!Array.from(dlg.querySelectorAll('.hotkeys-help-row')).find(
        r => /Go to Documents/i.test(r.textContent || '') && /1/.test(r.textContent || ''),
      ),
      // 2026-12-18: messages are SAVED (chats are pinned) — the shelf tab
      // and the P hotkey say Saved / Save; no shortcut row says "pin".
      hasSaved: !!Array.from(dlg.querySelectorAll('.hotkeys-help-row')).find(
        r => /Go to Saved/.test(r.textContent || '') && /2/.test(r.textContent || '') && !/⇧P|Shift\+P/.test(r.textContent || ''),
      ) && !!Array.from(dlg.querySelectorAll('.hotkeys-help-row')).find(
        r => /Save the highlighted message/.test(r.textContent || ''),
      ),
      saysPin: /\bpin/i.test(dlg.textContent || ''),
      // Spec H1 (2026-12-16): the platform's notation — ⌘ on Apple hosts,
      // Ctrl elsewhere, never "Win".
      saysWin: /\bWin\b/.test(dlg.textContent || ''),
      saysCtrlOffMac: /Ctrl\+Shift\+A/.test(dlg.textContent || ''),
    };
  });
  assert(snapshot, 'dialog disappeared between waitFor and evaluate');
  log(`headings=${JSON.stringify(snapshot.headings)} rows=${snapshot.rowCount}`);

  // Expected categories (order-insensitive, must all be present).
  const expected = ['Composer', 'Slash menu', 'Message navigation', 'Sessions', 'Voice'];
  for (const want of expected) {
    assert(
      snapshot.headings.includes(want),
      `missing category "${want}" in dialog; got ${JSON.stringify(snapshot.headings)}`,
    );
  }

  assert(snapshot.hasComposerEnter, 'expected a row describing the Send message binding');
  assert(snapshot.hasSlashSlash, 'expected a row describing the slash-popover binding');
  assert(snapshot.hasMessageNav, 'expected a row describing the message-navigation entry binding');
  assert(snapshot.hasActivityDrawer, 'expected rows for the drawer toggle (⌘⇧A), Go to Documents (⌘1) and Go to Activity (⌘3)');
  assert(snapshot.hasSaved, 'expected "Go to Saved" (⌘2) and "Save the highlighted message" (P) rows');
  assert(!snapshot.saysPin, 'messages are saved, not pinned: no shortcut row may say "pin"');
  assert(!snapshot.saysWin, 'H1: the shortcuts dialog must never say "Win"');
  if (!isMac) assert(snapshot.saysCtrlOffMac, 'H1: off a Mac, Cmd bindings must read Ctrl (expected "Ctrl+Shift+A")');
  assert(snapshot.rowCount >= 12, `expected ≥12 binding rows total, got ${snapshot.rowCount}`);
  log('categories + key rows present ✓');

  // Escape closes (built into <dialog>).
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => !document.querySelector('dialog.hotkeys-help-dialog[open]'),
    null,
    { timeout: 2_000 },
  );
  log('Esc closes ✓');

  // The composer's shortcuts hint is gone (2026-12-16, spec C1); the
  // footer menu item is the clickable entry point now.
  const hintGone = await page.evaluate(() => !document.getElementById('composer-hotkeys-hint'));
  assert(hintGone, 'the composer must not carry a keyboard-shortcuts hint any more');
  await page.click('#sb-account');
  await page.waitForSelector('#sb-menu:not([hidden])', { timeout: 3_000 });
  await page.click('#sb-hotkeys');
  await page.waitForSelector('dialog.hotkeys-help-dialog[open]', {
    state: 'visible', timeout: 3_000,
  });
  log('footer menu item opens ✓');
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => !document.querySelector('dialog.hotkeys-help-dialog[open]'),
    null,
    { timeout: 2_000 },
  );

  // Re-opening renders again (not a one-shot).
  await page.keyboard.down(modifier);
  await page.keyboard.press('/');
  await page.keyboard.up(modifier);
  await page.waitForSelector('dialog.hotkeys-help-dialog[open]', {
    state: 'visible', timeout: 3_000,
  });
  log('re-open works ✓');
  await page.keyboard.press('Escape');
}
