// Step 2, Voice — rendered from the AUDIO BRIDGE's provider catalogue (the
// mock plays the bridge; the proxy's real translation builds the document).
// The owner, 2026-12-19: "This menu should have a list of options for voice
// models, including options for both speech to text and text to speech, and
// duplex. And this should be the right arrow expand thing."
//
//   1  one group per slot, the catalogue's options in its order; capability
//      caveats and notes are the catalogue's own sentences
//   2  an option the catalogue marks unavailable is a disabled row with its
//      note — not clickable, no form
//   3  the form names the service and the slot; a rejected key shows the
//      service's words
//   4  a saved key is honest about the running audio service: "Saved", and
//      a restart note, until the service restarts
import { waitForReady, assert } from './lib.mjs';
import { CARD, wizardOpen, onStep, cardText, voiceGroups, cardState, openVoiceCard } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-voice';
export const DESCRIPTION = 'Setup wizard voice step: catalogue-driven cards per slot (speech to text, text to speech, live voice), caveats, unavailable entries, named form, saved-until-restart';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: true }); }

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await wizardOpen(page);
  await page.click(`${CARD} .setup-option[data-option="openai"]`);
  await onStep(page, 'chat', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-proj-good');
  await page.click(`${CARD} [data-role="connect"]`);

  // ── 1 ────────────────────────────────────────────────────────────────
  await onStep(page, 'speech', 'options');
  const head = await cardText(page);
  assert(/Step 2 of 3/.test(head) && /Connected: OpenAI · gpt-6-astra/.test(head), `step header keeps the model confirmation: ${head.slice(0, 160)}`);
  assert(await page.$$eval(`${CARD} input`, (i) => i.length) === 0, 'no key field on the list');
  const g = await voiceGroups(page);
  assert(g.map((x) => `${x.id}:${x.title}`).join('|') === 'stt:Speech to text|tts:Text to speech|live:Live voice', `groups in order: ${JSON.stringify(g.map((x) => x.title))}`);
  assert(g[0].rows.map((r) => `${r.id}:${r.label}`).join('|') === 'deepgram:Deepgram|elevenlabs:ElevenLabs Scribe|openai:OpenAI', `speech-to-text options: ${JSON.stringify(g[0].rows.map((r) => r.label))}`);
  assert(g[1].rows.map((r) => `${r.id}:${r.label}`).join('|') === 'deepgram_aura:Deepgram Aura|elevenlabs:ElevenLabs|openai:OpenAI', `text-to-speech options: ${JSON.stringify(g[1].rows.map((r) => r.label))}`);
  assert([...g[0].rows, ...g[1].rows].every((r) => r.kind === 'open' && r.chevron && r.state === null), 'every available card opens, with the chevron');
  assert(JSON.stringify(g[0].rows.map((r) => r.caveats)) === JSON.stringify([[], [], ['No speaker labels in meeting transcripts.']]), `caveats from the catalogue: ${JSON.stringify(g[0].rows.map((r) => r.caveats))}`);
  assert(/retires the models behind this route on 2027-01-06/.test(g[1].rows[2].text), 'the OpenAI text-to-speech note is the catalogue\'s');
  assert(g[2].rows.map((r) => `${r.id}:${r.kind}`).join('|') === 'realtime:open|gemini-live:unavailable', `live voice: a real option and an unavailable one: ${JSON.stringify(g[2].rows.map((r) => [r.id, r.kind]))}`);
  assert(g[2].rows[1].tag === 'via a Realtime-compatible gateway' && !g[2].rows[1].chevron, 'the unavailable entry carries the catalogue note');
  assert(g.every((x) => x.usage === null), 'no "how to use" line before anything is on');
  assert(!/DEEPGRAM_API_KEY|PARLEY_AUDIO|PARLEY_LIVE|ELEVENLABS_API_KEY/.test(await page.content()), 'no environment variable names for the slots reach the page');
  assert(!/Coming soon/.test(head), 'nothing is hard-coded as coming soon');
  log('cards come from the catalogue: three slots, caveats, notes ✓');

  // ── 2 ────────────────────────────────────────────────────────────────
  await page.click(`${CARD} .setup-option[data-option="gemini-live"]`);
  await page.waitForTimeout(300);
  const still = await page.$eval(CARD, (c) => ({ view: c.dataset.view, inputs: c.querySelectorAll('input').length }));
  assert(still.view === 'options' && still.inputs === 0, `an unavailable row does nothing: ${JSON.stringify(still)}`);
  assert(!mock.getSetupLog().some((r) => r.route === 'speech'), 'no request for an unavailable option');
  log('unavailable row is inert ✓');

  // ── 3 ────────────────────────────────────────────────────────────────
  await openVoiceCard(page, 'stt', 'deepgram');
  const form = await page.$eval(CARD, (c) => ({
    title: c.querySelector('.setup-title')?.textContent, lead: c.querySelector('.setup-lead')?.textContent,
    label: c.querySelector('.setup-field-label')?.textContent, type: c.querySelector('input[name="api_key"]')?.type,
    help: c.querySelector('.setup-link')?.href, helpText: c.querySelector('.setup-link')?.textContent, back: !!c.querySelector('[data-role="back"]'),
  }));
  assert(form.title === 'Deepgram for speech to text' && /Live and recorded transcription/.test(form.lead || '') && form.label === 'Deepgram API key'
    && form.type === 'password' && form.help === 'https://console.deepgram.com/' && form.helpText === 'Get a key' && form.back, `the form names the service and the slot: ${JSON.stringify(form)}`);
  await page.fill(`${CARD} input[name="api_key"]`, 'dg-invalid');
  await page.click(`${CARD} [data-role="connect"]`);
  await page.waitForFunction((sel) => { const s = document.querySelector(`${sel} .setup-status`); return s?.dataset.tone === 'error' && s.textContent.trim() === 'Invalid credentials.'; }, CARD, { timeout: 10_000, polling: 100 });
  assert(mock.getSpeechEnvNames().length === 0, 'a rejected key is not stored');
  log('named form; a rejected key shows the service\'s words ✓');

  // ── 4 ────────────────────────────────────────────────────────────────
  await page.fill(`${CARD} input[name="api_key"]`, 'dg-good-key');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech', 'options');
  await cardState(page, 'stt', 'deepgram', 'pending');
  // One Deepgram key: the default text-to-speech provider starts with it too.
  await cardState(page, 'tts', 'deepgram_aura', 'pending');
  const text = await cardText(page);
  assert(/Deepgram saved for speech to text\./.test(text), `the confirmation says saved, not connected: ${text.slice(0, 200)}`);
  assert((await page.$(`${CARD} [data-role="restart-note"]`)) !== null && /audio service has to restart/.test(text), 'the pending restart is said on the list');
  assert(!/Connected\n/.test(await page.$eval(`${CARD} .setup-groups`, (e) => e.innerText)), 'nothing claims to be connected before the restart');
  assert(!(await page.content()).includes('dg-good-key'), 'the key is gone from the page');
  const sent = mock.getSetupLog().filter((r) => r.route === 'speech');
  assert(sent.length === 2 && sent.every((r) => r.slot === 'stt' && r.option_id === 'deepgram' && r.fields.join() === 'api_key'), `speech requests name the slot: ${JSON.stringify(sent)}`);
  assert(mock.getSpeechEnvNames().join() === 'DEEPGRAM_API_KEY,PARLEY_AUDIO_STT_PROVIDER', `the server wrote the key and the slot selector: ${mock.getSpeechEnvNames()}`);
  assert((await page.$(`${CARD} [data-role="skip"]`)) === null && (await page.$(`${CARD} [data-role="continue"]`)) !== null, 'the way on is Continue');
  log('saved, restart required: said honestly ✓');

  await page.click(`${CARD} [data-role="continue"]`);
  await page.waitForFunction((sel) => { const s = document.querySelector(sel)?.dataset.step; return s === 'notifications' || s === 'done'; }, CARD, { timeout: 10_000, polling: 100 });
}
