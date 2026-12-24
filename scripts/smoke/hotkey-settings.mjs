// ⇧⌘, (Ctrl+Shift+, elsewhere) opens Settings, and the account menu's
// Settings row shows that shortcut as a hint.

import { waitForReady, assert } from './lib.mjs';

export const NAME = 'hotkey-settings';
export const DESCRIPTION = 'Shift+Cmd+, opens Settings; the account menu shows the hint';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export default async function run({ page, log }) {
  await waitForReady(page);
  const hint = await page.evaluate(() => document.getElementById('sb-settings-kbd')?.textContent || '');
  assert(/⇧⌘,|Ctrl\+Shift\+,/.test(hint), `Settings row shows its shortcut (got "${hint}")`);
  assert(!(await page.evaluate(() => document.getElementById('settings')?.classList.contains('on'))), 'Settings starts closed');

  const isMac = await page.evaluate(() => /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || ''));
  const modifier = isMac ? 'Meta' : 'Control';
  await page.keyboard.down(modifier);
  await page.keyboard.down('Shift');
  await page.keyboard.press('Comma');
  await page.keyboard.up('Shift');
  await page.keyboard.up(modifier);
  await page.waitForFunction(() => document.getElementById('settings')?.classList.contains('on'), null, { timeout: 3_000 });
  log('Settings opened by the shortcut ✓');
}
