// The Parley box's backups: their recovery key is shown ONCE in the setup
// flow, after notifications, with an explicit "I saved it" before Continue.
//
//   1  a box whose key is not yet saved gets a "Your recovery key" step (Step 4 of 4)
//   2  the key arrives through the explicit reveal (header), Continue waits for the box
//   3  Continue records it; the summary says backups run every night, key saved
//   4  a server without backups (every other wizard smoke) has no such step
import { waitForReady, assert } from './lib.mjs';
import { CARD, wizardOpen, onStep, cardText } from './setup-wizard-lib.mjs';
import { backupState, assertKeyDownload } from './settings-storage-backups.mjs';

export const NAME = 'setup-wizard-recovery-key';
export const DESCRIPTION = 'Setup wizard: the box recovery key step — explicit reveal, "I saved it" gates Continue, summary line';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: true }); }

const KEY = 'Z8N6V-K7Q2M-9XW4T-PL3RH-C5JD2-B1FGY';

export default async function run({ page, log }) {
  const s = { reveals: [], saved: 0, st: backupState({ recovery_key: { exists: true, acknowledged: false } }) };
  await page.route('**/api/parley/backup', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(s.st) }));
  await page.route('**/api/parley/backup/recovery-key', (r) => {
    s.reveals.push(r.request().headers()['x-parley-intent'] || null);
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ key: KEY }) });
  });
  await page.route('**/api/parley/backup/recovery-key/saved', (r) => {
    s.saved += 1; s.st.recovery_key.acknowledged = true;
    r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  await waitForReady(page);
  await wizardOpen(page);
  await page.click(`${CARD} .setup-option[data-option="openai"]`);
  await onStep(page, 'chat', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-proj-good');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech');
  assert(/Step 2 of 4/.test(await cardText(page)), 'four numbered steps when the key is unsaved');
  await page.click(`${CARD} [data-role="skip"]`);
  // Notifications: skip it whatever this browser supports.
  await page.waitForFunction((sel) => { const st = document.querySelector(sel)?.dataset.step; return st === 'notifications' || st === 'backup'; }, CARD, { timeout: 10_000, polling: 100 });
  if (await page.$eval(CARD, (c) => c.dataset.step) === 'notifications') {
    await page.click(`${CARD} .setup-foot button:first-child`);
  }

  // ── 1, 2 ─────────────────────────────────────────────────────────────
  await onStep(page, 'backup', 'recovery-key');
  await page.waitForFunction((sel) => document.querySelector(`${sel} [data-role="recovery-key"]`)?.textContent, CARD, { timeout: 8_000, polling: 100 });
  const text = await cardText(page);
  assert(/Step 4 of 4/.test(text) && /Your recovery key/.test(text) && /cannot be restored/.test(text), `the step explains itself: ${text.slice(0, 240)}`);
  assert(await page.$eval(`${CARD} [data-role="recovery-key"]`, (e) => e.textContent) === KEY, 'the key is shown');
  assert(s.reveals.length === 1 && s.reveals[0] === 'show-recovery-key', `one explicit reveal: ${JSON.stringify(s.reveals)}`);
  await assertKeyDownload(page, CARD, KEY, s.reveals);
  assert(await page.$eval(`${CARD} [data-role="key-saved"]`, (b) => b.disabled), 'Continue waits for "I saved it"');
  log('key step: explicit reveal, Continue gated ✓');

  // ── 3 ────────────────────────────────────────────────────────────────
  await page.check(`${CARD} [data-role="key-saved-check"]`);
  await page.click(`${CARD} [data-role="key-saved"]`);
  await onStep(page, 'done', 'done');
  assert(s.saved === 1, 'Continue recorded the key as saved');
  const summary = await page.$$eval(`${CARD} .setup-summary-row`, (rows) => rows.map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
  assert(summary.some((l) => /^Backups Every night at \d\d:\d\d · recovery key saved$/.test(l)), `summary: ${JSON.stringify(summary)}`);
  assert(!(await page.content()).includes(KEY), 'the key is gone from the page after the step');
  log('Continue records it; summary line ✓');
}
