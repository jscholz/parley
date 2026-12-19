// Settings › Agent has a "Voice services" row beside "Model connection": it
// shows the speech-to-text and text-to-speech providers and opens the wizard's
// voice step ALONE. Also: a box where speech is already configured is not
// skipped silently on first run — the step shows what is connected.
import { waitForReady, openSettingsSection, assert } from './lib.mjs';
import { W, CARD, wizardOpen, wizardClosed, onStep, cardText } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-voice-settings';
export const DESCRIPTION = 'Settings › Agent › Voice services row shows the speech providers; Change opens the voice step alone; saving updates the row';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const ROW = '#settings-group-agent .row[data-setup-row="speech"]';
const rowIs = (page, summary, action) => page.waitForFunction(([sel, s, a]) => {
  const r = document.querySelector(sel);
  return r?.querySelector('[data-role="setup-summary"]')?.textContent === s && r.querySelector('[data-role="setup-change"]')?.textContent === a;
}, [ROW, summary, action], { timeout: 10_000, polling: 100 });

// The audio service restarts by itself on this box: no restart note.
export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: false, save_needs_restart: false } }); }

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSettingsSection(page, 'agent');
  await rowIs(page, 'Not set up', 'Set up');
  const order = await page.$$eval('#settings-group-agent .row[data-setup-row]', (rows) => rows.map((r) => `${r.dataset.setupRow}:${r.querySelector('label')?.textContent}:${[...r.children].map((c) => c.className).join('+')}`));
  assert(order.join('|') === 'chat:Model connection:row-text+row-control|speech:Voice services:row-text+row-control', `the two rows, side by side, standard anatomy: ${order.join('|')}`);
  assert((await page.$(W)) === null, 'opening Settings does not open the wizard');
  log('Voice services row beside Model connection ✓');

  await page.click(`${ROW} [data-role="setup-change"]`);
  await wizardOpen(page);
  await onStep(page, 'speech', 'options');
  const text = await cardText(page);
  assert(/^Voice services/.test(text.trim()) && !/Step \d of/.test(text) && !/Connect a model/.test(text), `the voice step alone, no first-run progress: ${text.slice(0, 120)}`);
  assert(await page.$eval(W, (o) => o.dataset.mode === 'manage'), 'manage mode');
  assert(await page.$$eval(`${CARD} .setup-group-title`, (t) => t.map((x) => x.textContent).join('|')) === 'Speech to text|Text to speech|Live voice', 'the same grouped list');

  await page.click(`${CARD} .setup-group[data-group="stt"] .setup-option[data-option="deepgram"]`);
  await onStep(page, 'speech', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'dg-good-key');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech', 'options');
  await page.waitForFunction((sel) => document.querySelectorAll(`${sel} .setup-option[data-connected="1"]`).length === 2, CARD, { timeout: 10_000, polling: 100 });
  assert((await page.$(`${CARD} [data-role="restart-note"]`)) === null, 'no restart note when the server restarted the audio service itself');
  // The row behind the wizard is already current.
  await rowIs(page, 'Speech to text: Deepgram · Text to speech: Deepgram', 'Change');
  await page.click(`${CARD} [data-role="continue"]`);
  await wizardClosed(page);
  assert(await page.$eval('#settings', (s) => s.classList.contains('on')), 'Settings is still open underneath');
  assert(await page.$$eval('#settings-group-agent .row[data-setup-row]', (r) => r.length) === 2, 'still exactly two rows');
  log('Set up → key saved → row shows both providers ✓');

  // First run on a box whose speech is already configured: shown, not skipped.
  mock.setSetup({ needs_setup: true, speech: { connected: true, restart_required: true } });
  await waitForReady(page);
  await wizardOpen(page);
  await page.click(`${CARD} .setup-option[data-option="openai"]`);
  await onStep(page, 'chat', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-proj-good');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech', 'options');
  await page.waitForFunction((sel) => document.querySelectorAll(`${sel} .setup-option[data-connected="1"]`).length === 2, CARD, { timeout: 10_000, polling: 100 });
  assert((await page.$(`${CARD} [data-role="restart-note"]`)) !== null, 'a pending restart is shown on the list');
  assert((await page.$(`${CARD} [data-role="continue"]`)) !== null, 'Continue is offered');
  log('first run with speech already configured: shown as connected ✓');
}
