// The live voice slot's Sage preset and its Test connection button
// (owner, 2026-12-20).
//
//   1  Sage preset: the URL field shows the shape of an address (a
//      placeholder, not a value), the model is cleared, no key is asked
//      for, the voice is a picker (Server default / redacted / Thalia); OpenAI
//      after it turns the voice back into a text box; a key typed for
//      OpenAI is emptied when Sage is picked, so neither Test connection
//      nor Save sends it to the GPU server (review duplex #3)
//   2  Test connection: run by the AUDIO BRIDGE (here the mock stands in
//      for it), with what is typed; the result is compact and distinct per
//      state — Reachable (session, audio round trip, capacity), Busy (the
//      capacity that is taken), Unreachable (why). Nothing is saved.
//   3  Save: the card says Saved / Connected, and the step says a restart
//      is needed when the audio service did not restart by itself
//
// Every wait polls.

import { waitForReady, openSettingsSection, assert, pollUntil } from './lib.mjs';
import { CARD, wizardOpen, onStep, cardState, openVoiceCard } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-live-test';
export const DESCRIPTION = 'Live voice: Sage preset (placeholder, no key, voice picker) and Test connection from the bridge (reachable / busy / unreachable); saved vs restart required';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: true, restart_required: false, save_needs_restart: true } }); }

const ROW = '#settings-group-agent .row[data-setup-row="speech"]';
const form = () => {
  const c = document.querySelector('[data-setup-wizard] .setup-card');
  const f = (n) => c.querySelector(`[name="${n}"]`);
  const t = c.querySelector('.setup-live-test');
  return {
    url: f('url').value, urlPlaceholder: f('url').placeholder, model: f('model').value,
    voiceTag: f('voice').tagName, voiceOptions: f('voice').tagName === 'SELECT' ? [...f('voice').options].map((o) => `${o.value}:${o.textContent}`) : null,
    voice: f('voice').value, key: f('api_key')?.value ?? null,
    pressed: [...c.querySelectorAll('.setup-preset')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.preset),
    test: t && !t.hidden ? { state: t.dataset.state, tone: t.dataset.tone, headline: t.querySelector('.setup-live-test-headline')?.textContent,
      lines: [...t.querySelectorAll('.setup-live-test-line')].map((l) => `${l.dataset.ok}:${l.textContent.slice(1)}`) } : null,
    status: c.querySelector('.setup-status')?.textContent.trim() || '',
  };
};
const until = (page, fn, arg, label) => pollUntil(page, fn, arg, { timeout: 10_000, label });

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSettingsSection(page, 'agent');
  await page.click(`${ROW} [data-role="setup-change"]`);
  await wizardOpen(page);
  await onStep(page, 'speech', 'options');
  await openVoiceCard(page, 'live', 'realtime');

  // ── 1 ────────────────────────────────────────────────────────────────
  await page.click(`${CARD} .setup-preset[data-preset="openai"]`);
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-typed-for-openai-0000');
  await page.click(`${CARD} .setup-preset[data-preset="openai"]`);       // the same preset again keeps it
  assert((await page.evaluate(form)).key === 'sk-typed-for-openai-0000', '1: pressing the same preset again must keep the typed key');
  await page.click(`${CARD} .setup-preset[data-preset="sage"]`);
  let f = await page.evaluate(form);
  assert(f.key === '', `1: switching to Sage must empty the OpenAI key: ${JSON.stringify(f)}`);
  assert(f.url === '' && f.urlPlaceholder === 'wss://your-gpu-host:10443/v1/realtime' && f.model === '' && f.pressed.join() === 'sage',
    `1: Sage shows the address shape, clears OpenAI's values: ${JSON.stringify(f)}`);
  assert(f.voiceTag === 'SELECT' && JSON.stringify(f.voiceOptions) === '[":Server default","redacted:redacted","thalia:Thalia"]', `1: Sage voices are a picker: ${JSON.stringify(f)}`);
  await page.selectOption(`${CARD} select[name="voice"]`, 'thalia');
  await page.click(`${CARD} .setup-preset[data-preset="openai"]`);
  f = await page.evaluate(form);
  assert(f.voiceTag === 'INPUT' && f.urlPlaceholder !== 'wss://your-gpu-host:10443/v1/realtime' && f.url === 'wss://api.openai.com/v1/realtime', `1: OpenAI turns the voice back into text: ${JSON.stringify(f)}`);
  await page.click(`${CARD} .setup-preset[data-preset="sage"]`);
  log('1 Sage preset: placeholder URL, no model, no key, voice picker; OpenAI restores the text box');

  // ── 2 ────────────────────────────────────────────────────────────────
  await page.fill(`${CARD} input[name="url"]`, 'wss://gpu.example:10443/v1/realtime');
  await page.selectOption(`${CARD} select[name="voice"]`, 'redacted');
  const envBefore = mock.getSpeechEnvNames().join();
  await page.click(`${CARD} [data-role="test-connection"]`);
  await until(page, () => document.querySelector('[data-setup-wizard] .setup-live-test')?.dataset.state === 'reachable', undefined, '2: no Reachable result');
  f = await page.evaluate(form);
  assert(f.test.tone === 'ok' && f.test.headline === 'Reachable'
    && JSON.stringify(f.test.lines) === JSON.stringify(['yes:Reachable from the audio service', 'yes:Session started', 'yes:Audio round trip 1.4 s', 'info:0 of 2 calls in use']),
    `2: reachable: ${JSON.stringify(f.test)}`);
  const asked = mock.getSetupLog().filter((e) => e.route === 'speech-test').at(-1);
  assert(asked && asked.option_id === 'realtime' && asked.fields.sort().join() === 'PARLEY_LIVE_URL,PARLEY_LIVE_VOICE', `2: the bridge was asked with what was typed (and no OpenAI key): ${JSON.stringify(asked)}`);
  assert(mock.getSpeechEnvNames().join() === envBefore, '2: a test saves nothing');

  mock.setLiveTest({ state: 'busy', detail: 'The server is up, and busy with other calls right now.', server: 'wss://gpu.example:10443/v1/realtime',
    checks: { reachable: true, session: null, audio: null }, health: { ready: true, busy: true, conversations: 2, max_conversations: 2 } }, 300);
  await page.click(`${CARD} [data-role="test-connection"]`);
  await until(page, () => /trying the server/.test(document.querySelector('[data-setup-wizard] .setup-status')?.textContent || ''), undefined, '2: no progress line while the bridge tries');
  await until(page, () => document.querySelector('[data-setup-wizard] .setup-live-test')?.dataset.state === 'busy', undefined, '2: no Busy result');
  f = await page.evaluate(form);
  assert(f.test.tone === 'warn' && f.test.headline === 'Busy' && f.test.lines.includes('no:2 of 2 calls in use'), `2: busy: ${JSON.stringify(f.test)}`);

  mock.setLiveTest({ state: 'unreachable', detail: 'Could not connect (ConnectionRefusedError).', server: 'wss://gpu.example:10443/v1/realtime',
    checks: { reachable: false, session: null, audio: null }, health: null });
  await page.click(`${CARD} [data-role="test-connection"]`);
  await until(page, () => document.querySelector('[data-setup-wizard] .setup-live-test')?.dataset.state === 'unreachable', undefined, '2: no Unreachable result');
  f = await page.evaluate(form);
  assert(f.test.tone === 'error' && f.test.headline === 'Unreachable' && f.test.lines.includes('no:Could not connect (ConnectionRefusedError).'), `2: unreachable: ${JSON.stringify(f.test)}`);
  assert(await page.$eval(`${CARD} .setup-live-test`, (t) => t.getAttribute('role')) === 'alert', '2: an unreachable server is announced');
  log('2 Test connection from the bridge: Reachable (session, round trip, capacity) / Busy (2 of 2) / Unreachable (why); nothing saved');

  // ── 3 ────────────────────────────────────────────────────────────────
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech', 'options');
  await cardState(page, 'live', 'realtime', 'pending');
  await until(page, () => !!document.querySelector('[data-setup-wizard] [data-role="restart-note"]'), undefined, '3: no restart note');
  assert(mock.getSpeechEnv('PARLEY_LIVE_URL') === 'wss://gpu.example:10443/v1/realtime' && mock.getSpeechEnv('PARLEY_LIVE_VOICE') === 'redacted' && !mock.getSpeechEnv('PARLEY_LIVE_API_KEY'),
    `3: saved as typed, no key: ${mock.getSpeechEnvNames()}`);
  log('3 saved: the card reads Saved and the step says the audio service must restart');
}
