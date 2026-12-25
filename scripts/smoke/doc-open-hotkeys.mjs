// Open-document HOTKEYS (ported from doc-rail-hotkeys, 2026-12-25): the
// hotkeyDocTabs prefix + 1…9 selects the Nth open document in tab order
// (the Documents list's open rows, 1 = top), opening the drawer and its
// reader, with the old tab toggle (the doc already in front closes). The
// default prefix is ⌘⌥ / Ctrl+Alt since bare ⌘1/2/3 became the right
// drawer's go-to-tab keys (and ⌘⇧3/4/5 are macOS screenshot keys).
// A stored old default (bare ⌘ or ⌘⇧) migrates to ⌘⌥ on read (unit-
// tested in settings.test.ts); 7 below checks the composer gets no
// character from the chord.
//
// The dispatcher matches on e.code ('Digit1'…'Digit9'), NOT e.key:
// shift+digit mangles e.key layout-dependently ('!' on US, '+' on
// German). Playwright's keyboard.press takes the code name directly, so
// this ALSO fails if the implementation regresses to e.key matching.
//
// Covered here:
//   1. Ctrl+Alt+Digit2 selects the SECOND doc and opens its reader.
//   2. The hotkey fires from inside the composer (modifier combos are
//      not typing — the isShortcut path).
//   3. Hotkey of the doc already in front toggles the drawer closed
//      (click parity); with the drawer closed, the hotkey reopens it.
//   4. A digit with no tab behind it (Digit9, 3 docs open) is NOT
//      claimed — no drawer state change.
//   5. Ctrl+Alt+Digit0 → the Documents list under the same prefix,
//      with the Documents tab selected, and toggle parity (again on the
//      open list closes the drawer).
//   6. Bare Ctrl+Digit1…3 are NOT documents any more: they go to the
//      drawer's tabs (right-drawer-header-toggle covers the tabs).

import { waitForReady, waitOpenDocs } from './lib.mjs';

export const NAME = 'doc-open-hotkeys';
export const DESCRIPTION = 'Open-document hotkeys: Ctrl+Alt+Digit_n selects open doc n in list order, works from inputs, toggle parity, Digit0 = list; bare Ctrl+Digit is the tab keys';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT_ID = 'mock-doc-rail-hotkeys-chat';

export function MOCK_SETUP(mock) {
  const t0 = Date.now() / 1000 - 60;
  mock.addChat(CHAT_ID, {
    title: 'Doc rail hotkeys chat',
    messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_hotkeys_seed', timestamp: t0 }],
    lastActiveAt: Date.now() - 1000,
  });
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);

  const push = (title, content, path) => mock.pushEnvelope({
    type: 'doc_show', chat_id: CHAT_ID, title, content, format: 'markdown', path,
  });
  push('First doc', '# One\n\nFIRST-MARK', '/w/one.md');
  push('Second doc', '# Two\n\nSECOND-MARK', '/w/two.md');
  push('Third doc', '# Three\n\nTHIRD-MARK', '/w/three.md');
  await waitOpenDocs(page, 3);

  const readerHas = (mark) => page.waitForFunction(
    (m) => document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes(m),
    mark, { timeout: 4000, polling: 50 },
  );
  const drawerOpen = () => page.evaluate(() => document.body.classList.contains('pin-drawer-open'));

  // 1. Second tab via hotkey (reader currently shows Third — the last
  // push activated it).
  await page.keyboard.press('Control+Alt+Digit2');
  await readerHas('SECOND-MARK');
  const sel = await page.evaluate(() => import('/build/rightDrawer/docStore.mjs').then((m) => m.tabOrderDocs().findIndex((d) => d.id === m.currentDoc()?.id)));
  if (sel !== 1) throw new Error(`hotkey 2 must select position 1, got ${sel}`);
  log('Ctrl+Alt+Digit2 selected the second doc');

  // 2. From inside the composer — modifier combos fire even in inputs.
  // 7. …and the chord types nothing into it (the keydown is claimed).
  // The Mac chord (Meta+Alt) takes the same path.
  await page.click('#composer-input');
  await page.keyboard.press('Meta+Alt+Digit3');
  await readerHas('THIRD-MARK');
  await page.click('#composer-input');
  await page.keyboard.press('Control+Alt+Digit1');
  await readerHas('FIRST-MARK');
  const typed = await page.evaluate(() => {
    const el = document.getElementById('composer-input');
    return el ? (('value' in el) ? el.value : el.textContent) : null;
  });
  if (typed) throw new Error(`the chord must not type into the composer, got ${JSON.stringify(typed)}`);
  log('hotkey fires with focus in the composer (Meta+Alt and Ctrl+Alt), types nothing');

  // 3. Click parity: same-doc hotkey with its reader in front toggles
  // the drawer closed; pressing again reopens on the same doc.
  await page.keyboard.press('Control+Alt+Digit1');
  await page.waitForFunction(
    () => !document.body.classList.contains('pin-drawer-open'),
    null, { timeout: 4000, polling: 50 },
  );
  await page.keyboard.press('Control+Alt+Digit1');
  await page.waitForFunction(
    () => document.body.classList.contains('pin-drawer-open'),
    null, { timeout: 4000, polling: 50 },
  );
  await readerHas('FIRST-MARK');
  log('same-doc hotkey toggles the drawer (click parity)');

  // 4. No tab at position 9 → the keystroke is not claimed; nothing
  // changes.
  const before = await drawerOpen();
  await page.keyboard.press('Control+Alt+Digit9');
  await page.waitForTimeout(300);
  if (await drawerOpen() !== before) throw new Error('unmapped digit must not change drawer state');
  log('digit beyond the tab count is left to the browser');

  // 5. Ctrl+Alt+Digit0 → the Documents list. From the reader (First
  // doc is in front), ONE press lands on the LIST.
  await page.keyboard.press('Control+Alt+Digit0');
  await page.waitForFunction(
    () => document.querySelectorAll('#doc-drawer-body .doc-shelf-open .doc-shelf-item').length === 3,
    null, { timeout: 4000, polling: 50 },
  );
  const docsTab = await page.evaluate(() => document.getElementById('btn-doc-drawer-rail')?.getAttribute('aria-selected'));
  if (docsTab !== 'true') throw new Error(`Ctrl+Alt+0: the Documents tab must be selected, got ${docsTab}`);
  log('Ctrl+Alt+Digit0 opens the Documents list');

  // Toggle parity: Digit0 with the list already in front closes.
  await page.keyboard.press('Control+Alt+Digit0');
  await page.waitForFunction(
    () => !document.body.classList.contains('pin-drawer-open'),
    null, { timeout: 4000, polling: 50 },
  );
  log('Ctrl+Alt+Digit0 on the open list toggles the drawer closed');

  // 6. Bare Ctrl+Digit2 is the Saved tab now, not the second document.
  await page.keyboard.press('Control+Digit2');
  await page.waitForFunction(
    () => document.body.classList.contains('pin-drawer-open')
      && document.getElementById('btn-pin-drawer-rail')?.getAttribute('aria-selected') === 'true',
    null, { timeout: 4000, polling: 50 },
  );
  log('bare Ctrl+Digit2 goes to Saved (the tab keys own bare digits 1–3)');
}
