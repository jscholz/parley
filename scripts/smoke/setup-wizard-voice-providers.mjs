// Voice services from Settings, on a box whose audio service restarts by
// itself after a save:
//   1  "Voice services" row beside "Model connection"; opens the step alone
//   2  a different provider per slot, each shown truthfully
//   3  a key shared by two slots is typed once: the other slot's card
//      offers "Use for this too"
//   4  live voice: a real form for a Realtime-compatible server, with a
//      preset that fills it in and makes its key required; once on, one
//      line says how to use it
//   5  the row summarises every slot
import { waitForReady, openSettingsSection, assert } from './lib.mjs';
import { W, CARD, wizardOpen, wizardClosed, onStep, cardText, voiceGroups, cardState, openVoiceCard } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-voice-providers';
export const DESCRIPTION = 'Voice services (Settings): a provider per slot, shared key reused with one tap, live voice endpoint form with preset, per-slot summary';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const ROW = '#settings-group-agent .row[data-setup-row="speech"]';
const rowIs = (page, summary, action) => page.waitForFunction(([sel, s, a]) => {
  const r = document.querySelector(sel);
  return r?.querySelector('[data-role="setup-summary"]')?.textContent === s && r.querySelector('[data-role="setup-change"]')?.textContent === a;
}, [ROW, summary, action], { timeout: 10_000, polling: 100 });
const save = async (page) => { await page.click(`${CARD} [data-role="connect"]`); await onStep(page, 'speech', 'options'); };
const statusIs = (page, text) => page.waitForFunction(([sel, t]) => document.querySelector(`${sel} .setup-status`)?.textContent.trim() === t, [CARD, text], { timeout: 10_000, polling: 100 });

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: false, save_needs_restart: false } }); }

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSettingsSection(page, 'agent');

  // ── 1 ────────────────────────────────────────────────────────────────
  await rowIs(page, 'Not set up', 'Set up');
  const order = await page.$$eval('#settings-group-agent .row[data-setup-row]', (rows) => rows.map((r) => `${r.dataset.setupRow}:${r.querySelector('label')?.textContent}:${[...r.children].map((c) => c.className).join('+')}`));
  assert(order.join('|') === 'chat:Model connection:row-text+row-control|speech:Voice services:row-text+row-control', `the two rows, standard anatomy: ${order.join('|')}`);
  assert((await page.$(W)) === null, 'opening Settings does not open the wizard');
  await page.click(`${ROW} [data-role="setup-change"]`);
  await wizardOpen(page);
  await onStep(page, 'speech', 'options');
  const text = await cardText(page);
  assert(/^Voice services/.test(text.trim()) && !/Step \d of/.test(text) && !/Connect a model/.test(text), `the voice step alone: ${text.slice(0, 120)}`);
  assert(await page.$eval(W, (o) => o.dataset.mode === 'manage'), 'manage mode');
  log('Voice services row opens the step alone ✓');

  // ── 2 ────────────────────────────────────────────────────────────────
  await openVoiceCard(page, 'stt', 'deepgram');
  await page.fill(`${CARD} input[name="api_key"]`, 'dg-good-key');
  await save(page);
  await cardState(page, 'stt', 'deepgram', '1');
  assert(/Deepgram connected for speech to text\./.test(await cardText(page)), 'restarted by itself: connected, not merely saved');
  assert((await page.$(`${CARD} [data-role="restart-note"]`)) === null, 'no restart note when the audio service restarted');
  await openVoiceCard(page, 'tts', 'elevenlabs');
  assert(await page.$eval(`${CARD} .setup-title`, (t) => t.textContent) === 'ElevenLabs for text to speech', 'the form names the slot');
  await page.fill(`${CARD} input[name="api_key"]`, 'el-good-key');
  await save(page);
  await cardState(page, 'tts', 'elevenlabs', '1');
  assert(/ElevenLabs connected for text to speech\. The key was saved without being checked\./.test(await cardText(page)), 'a provider with no free key check says the key was not verified');
  let g = await voiceGroups(page);
  const states = (grp) => Object.fromEntries(grp.rows.map((r) => [r.id, r.state || r.kind]));
  assert(JSON.stringify(states(g[0])) === JSON.stringify({ deepgram: 'connected', elevenlabs: 'use-saved', openai: 'open' }), `speech to text: ${JSON.stringify(states(g[0]))}`);
  assert(JSON.stringify(states(g[1])) === JSON.stringify({ deepgram_aura: 'use-saved', elevenlabs: 'connected', openai: 'open' }), `text to speech: ${JSON.stringify(states(g[1]))}`);
  await rowIs(page, 'Speech to text: Deepgram · Text to speech: ElevenLabs · Live voice: off', 'Change');
  log('Deepgram for speech to text + ElevenLabs for text to speech, each shown as itself ✓');

  // ── 3 ────────────────────────────────────────────────────────────────
  const use = `${CARD} .setup-group[data-group="stt"] .setup-option[data-option="elevenlabs"] [data-role="use-saved"]`;
  assert(/Key saved/.test(await page.$eval(`${CARD} .setup-group[data-group="stt"] .setup-option[data-option="elevenlabs"]`, (e) => e.textContent)), 'the card says the key is saved');
  assert(await page.$eval(use, (b) => b.textContent === 'Use for this too' && b.getBoundingClientRect().height >= 44), 'one 44px button, no form');
  await page.click(use);
  await cardState(page, 'stt', 'elevenlabs', '1');
  const reuse = mock.getSetupLog().filter((r) => r.route === 'speech').pop();
  assert(reuse.slot === 'stt' && reuse.option_id === 'elevenlabs' && reuse.fields.length === 0, `reuse sends no key: ${JSON.stringify(reuse)}`);
  g = await voiceGroups(page);
  assert(states(g[0]).deepgram === 'use-saved' && states(g[0]).elevenlabs === 'connected', `speech to text moved to ElevenLabs; Deepgram's key is still offered: ${JSON.stringify(states(g[0]))}`);
  assert(mock.getSpeechEnv('PARLEY_AUDIO_STT_PROVIDER') === 'elevenlabs' && mock.getSpeechEnv('PARLEY_AUDIO_TTS_PROVIDER') === 'elevenlabs', 'the server wrote both selectors');
  log('shared key reused with one tap ✓');

  // ── 4 ────────────────────────────────────────────────────────────────
  await openVoiceCard(page, 'live', 'realtime');
  const fields = await page.$$eval(`${CARD} .setup-field`, (els) => els.map((f) => `${f.querySelector('.setup-field-label')?.textContent}:${f.querySelector('input')?.name}:${f.querySelector('input')?.type}`));
  assert(fields.join('|') === 'Server URL:url:url|API key:api_key:password|Model:model:text|Voice:voice:text', `the endpoint form: ${fields.join('|')}`);
  // A bad address is refused by the server, in words.
  await page.fill(`${CARD} input[name="url"]`, 'ftp://nope');
  await page.click(`${CARD} [data-role="connect"]`);
  await statusIs(page, 'Server URL must start with http://, https://, ws:// or wss://');
  // An own server needs no key.
  await page.fill(`${CARD} input[name="url"]`, 'ws://192.168.1.20:8000/v1/realtime');
  await save(page);
  await cardState(page, 'live', 'realtime', '1');
  g = await voiceGroups(page);
  assert(g[2].usage === 'To use it, pick Duplex in the call button’s options (the arrow beside it).', `how to use it: ${g[2].usage}`);
  assert(g[0].usage === null && g[1].usage === null, 'only the live group carries a usage line');
  // The preset fills the form in and makes its key required.
  await openVoiceCard(page, 'live', 'realtime');
  assert(/A server is already saved\. Saving here replaces all of its settings\./.test(await cardText(page)), 'replacing is announced');
  await page.click(`${CARD} .setup-preset[data-preset="openai"]`);
  const filled = await page.$eval(CARD, (c) => ({ url: c.querySelector('input[name="url"]').value, model: c.querySelector('input[name="model"]').value,
    pressed: c.querySelector('.setup-preset').getAttribute('aria-pressed'), focus: document.activeElement?.getAttribute('name') }));
  assert(filled.url === 'wss://api.openai.com/v1/realtime' && filled.model === 'gpt-realtime' && filled.pressed === 'true' && filled.focus === 'api_key', `preset filled the form and moved to the key: ${JSON.stringify(filled)}`);
  await page.click(`${CARD} [data-role="connect"]`);
  await statusIs(page, 'API key is required.');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-live-key');
  await save(page);
  await cardState(page, 'live', 'realtime', '1');
  assert(mock.getSpeechEnv('PARLEY_LIVE_URL') === 'wss://api.openai.com/v1/realtime' && mock.getSpeechEnv('PARLEY_LIVE_MODEL') === 'gpt-realtime' && mock.getSpeechEnv('PARLEY_LIVE_API_KEY') === '(set)',
    `the server mapped the form to its own names: ${mock.getSpeechEnvNames()}`);
  assert(!(await page.content()).includes('sk-live-key'), 'the key is gone from the page');
  log('live voice: endpoint form, preset, usage line ✓');

  // ── 5 ────────────────────────────────────────────────────────────────
  await rowIs(page, 'Speech to text: ElevenLabs Scribe · Text to speech: ElevenLabs · Live voice: Realtime-compatible server', 'Change');
  await page.click(`${CARD} [data-role="continue"]`);
  await wizardClosed(page);
  assert(await page.$eval('#settings', (s) => s.classList.contains('on')), 'Settings is still open underneath');
  assert(await page.$$eval('#settings-group-agent .row[data-setup-row]', (r) => r.length) === 2, 'still exactly two rows');
  log('row summarises every slot ✓');
}
