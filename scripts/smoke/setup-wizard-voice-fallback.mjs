// Two honest edge states of the voice step:
//   1  the audio service does not answer: the step is never empty — a
//      built-in Deepgram entry is offered and the page says why
//   2  first run on a box whose speech is already saved but not yet running
//      (restart required): shown as saved with the restart note, not
//      skipped silently; after the restart it reads connected
import { waitForReady, openSettingsSection, assert } from './lib.mjs';
import { CARD, wizardOpen, wizardClosed, onStep, cardText, voiceGroups, cardState, openVoiceCard } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-voice-fallback';
export const DESCRIPTION = 'Voice step: audio service unreachable → built-in Deepgram entry with an explanation; saved-but-not-restarted is shown as saved, then connected after the restart';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const ROW = '#settings-group-agent .row[data-setup-row="speech"]';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: false, bridge_down: true } }); }

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSettingsSection(page, 'agent');
  await page.waitForSelector(`${ROW} [data-role="setup-change"]`, { timeout: 8_000 });
  await page.click(`${ROW} [data-role="setup-change"]`);
  await wizardOpen(page);
  await onStep(page, 'speech', 'options');

  // ── 1 ────────────────────────────────────────────────────────────────
  assert(/audio service is not answering, so only Deepgram can be set up right now/.test(await page.$eval(`${CARD} [data-role="fallback-note"]`, (n) => n.textContent)), 'the page says why the list is short');
  let g = await voiceGroups(page);
  assert(g.map((x) => `${x.id}:${x.rows.map((r) => r.id).join(',')}`).join('|') === 'stt:deepgram|tts:deepgram_aura', `the built-in minimum: ${JSON.stringify(g.map((x) => [x.id, x.rows.map((r) => r.id)]))}`);
  await openVoiceCard(page, 'stt', 'deepgram');
  await page.fill(`${CARD} input[name="api_key"]`, 'dg-good-key');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech', 'options');
  await cardState(page, 'stt', 'deepgram', '1');
  assert((await page.$(`${CARD} [data-role="restart-note"]`)) !== null, 'nobody can ask the audio service, so the restart is still owed');
  assert((await page.$(`${CARD} [data-role="fallback-note"]`)) !== null, 'still marked as the fallback list');
  await page.click(`${CARD} [data-role="continue"]`);
  await wizardClosed(page);
  log('unreachable audio service: built-in Deepgram entry, explained ✓');

  // ── 2 ────────────────────────────────────────────────────────────────
  mock.setSetup({ needs_setup: true, speech: { connected: true, restart_required: true } });
  await waitForReady(page);
  await wizardOpen(page);
  await page.click(`${CARD} .setup-option[data-option="openai"]`);
  await onStep(page, 'chat', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-proj-good');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech', 'options');
  await cardState(page, 'stt', 'deepgram', 'pending');
  await cardState(page, 'tts', 'deepgram_aura', 'pending');
  const text = await cardText(page);
  assert((await page.$(`${CARD} [data-role="restart-note"]`)) !== null && (await page.$(`${CARD} [data-role="continue"]`)) !== null && (await page.$(`${CARD} [data-role="fallback-note"]`)) === null,
    `saved-but-not-running is shown, with the way on: ${text.slice(0, 200)}`);
  g = await voiceGroups(page);
  assert(g.length === 3, 'the full catalogue again');
  log('already saved, restart owed: shown as saved, not skipped ✓');

  // The audio service restarts; the next look at the step says connected.
  mock.restartAudio();
  await page.keyboard.press('Escape');
  await wizardClosed(page);
  await page.fill('#composer-input', 'hello');
  await page.evaluate(() => document.getElementById('composer-send')?.click());
  await page.waitForFunction(() => document.getElementById('composer-input')?.value === '', null, { timeout: 8_000, polling: 100 });
  await openSettingsSection(page, 'agent');
  await page.waitForFunction((sel) => document.querySelector(`${sel} [data-role="setup-summary"]`)?.textContent === 'Speech to text: Deepgram · Text to speech: Deepgram Aura · Live voice: off', ROW, { timeout: 10_000, polling: 100 });
  await page.click(`${ROW} [data-role="setup-change"]`);
  await wizardOpen(page);
  await onStep(page, 'speech', 'options');
  await cardState(page, 'stt', 'deepgram', '1');
  assert((await page.$(`${CARD} [data-role="restart-note"]`)) === null, 'the restart note is gone once the service runs the choice');
  log('after the restart: connected ✓');
}
