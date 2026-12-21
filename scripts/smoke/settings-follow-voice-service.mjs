// What Settings shows is a function of the voice service that is set up.
// The owner, 2026-12-19: "that whole concept [key terms] might be specific
// to the model provider … if when they set up the box they went with the
// Deepgram key, then the Deepgram settings are activated, but not otherwise."
//
// The app decides from ONE document (GET /api/parley/speech/effective: the
// provider per slot and the capabilities it declares) — the mock's OpenAI
// speech-to-text here is played WITHOUT key terms or speaker labels to
// prove the rows follow capabilities, not provider names.
//
//   A  Deepgram running: every speech row is there; no explanation line
//   B  switch provider in Voice services: rows change WITHOUT a reload —
//      key terms and speaker labels go (hidden, not greyed), one quiet line
//      says why and links to Voice services; stored values are kept and
//      are not sent
//   C  the voice picker lists the current provider's voices; one choice per
//      provider, each coming back when its provider does
//   D  Realtime appears in the call menu's style picker once a live server is set up
//   E  nothing set up: the Voice section is a single row to Voice services
import { waitForReady, openSettingsSection, pollUntil, assert } from './lib.mjs';
import { CARD, wizardOpen, wizardClosed, onStep, cardState, openVoiceCard } from './setup-wizard-lib.mjs';

export const NAME = 'settings-follow-voice-service';
export const DESCRIPTION = 'Speech settings follow the current voice service: unsupported rows hidden with values kept, per-provider voice, no-provider pointer row, all without a reload';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const LIMITED = { 'stt:openai': ['batch', 'interim', 'live'] };       // no keyterms, no diarize
export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: true, save_needs_restart: false, capabilities: LIMITED } }); }

const rows = (page) => page.evaluate(() => {
  const off = (sel) => { const el = document.querySelector(sel); return !el || el.classList.contains('speech-off'); };
  const shown = (sel) => { const el = document.querySelector(sel); return !!el && getComputedStyle(el).display !== 'none'; };
  const voice = document.getElementById('set-voice');
  return {
    keytermsOff: off('.row[data-speech-needs="keyterms"]'), keytermsShown: shown('.row[data-speech-needs="keyterms"]'),
    twoPassOff: off('.row[data-speech-needs="two-pass"]'), diarizeOff: off('.row[data-speech-needs="diarize"]'),
    voiceOff: off('#row-tts-voice-server'), voices: [...voice.options].map((o) => o.value), voice: voice.value,
    liveVoiceOff: !!document.querySelector('#call-mode-menu [data-call-style="realtime"]')?.hidden, liveDictationOff: off('#call-mode-menu [data-toggle="dictateRealtime"]'),
    hint: !document.getElementById('speech-depends-hint').hidden, pointer: !document.getElementById('speech-setup-row').hidden,
    sttEngine: document.querySelector('#set-streaming-engine option[value="server"]').textContent,
    ttsEngine: document.querySelector('#set-tts-engine option[value="server"]').textContent,
    chips: [...document.querySelectorAll('#keyterms-chips > *')].map((c) => c.textContent.replace(/[×✕]/g, '').trim()).filter(Boolean),
  };
});
const until = (page, fn, label) => pollUntil(page, fn, undefined, { timeout: 10_000, label });
const stored = (page) => page.evaluate(async () => { const s = (await import('/build/settings.mjs')).get(); return { voice: s.voice, ttsVoices: s.ttsVoices, diarize: s.captureDiarize }; });
const wouldSend = (page) => page.evaluate(async () => {
  const caps = await import('/build/speechCapabilities.mjs');
  const s = (await import('/build/settings.mjs')).get();
  return { keyterms: caps.supports(caps.get(), 'keyterms'), diarize: caps.supports(caps.get(), 'diarize'), callVoice: caps.voiceForCall(caps.get(), s) };
});
const saveKey = async (page, group, option, key) => {
  await openVoiceCard(page, group, option);
  await page.fill(`${CARD} input[name="api_key"]`, key);
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech', 'options');
  await cardState(page, group, option, '1');
};
const useSaved = async (page, group, option) => {
  await page.click(`${CARD} .setup-group[data-group="${group}"] .setup-option[data-option="${option}"] [data-role="use-saved"]`);
  await cardState(page, group, option, '1');
};
const openVoiceServices = async (page) => {
  await page.evaluate(() => document.querySelector('#settings-group-agent .row[data-setup-row="speech"] [data-role="setup-change"]').click());
  await wizardOpen(page);
  await onStep(page, 'speech', 'options');
};
// The server-voice row is an Advanced row: drive the control itself, as a
// user in Advanced mode would, without depending on that mode here.
const pickVoice = (page, id) => page.evaluate((v) => { const sel = document.getElementById('set-voice'); sel.value = v; sel.dispatchEvent(new Event('change', { bubbles: true })); }, id);
// Settings stays open through the scenario: switch tabs the way the nav does.
const NAV = { 'voice-input': 'voice', 'voice-output': 'voice' };
const section = async (page, name) => {
  if (!(await page.evaluate(() => document.getElementById('settings')?.classList.contains('on')))) return openSettingsSection(page, name);
  await page.evaluate((t) => document.querySelector(`.settings-nav-btn[data-target="${t}"]`)?.click(), NAV[name] || name);
  await page.waitForFunction((n) => { const g = document.querySelector(`.settings-group[data-section="${n}"]`); return !!g && !g.hidden; }, name, { timeout: 8_000, polling: 100 });
};
const closeWizard = async (page) => { await page.click(`${CARD} [data-role="continue"]`); await wizardClosed(page); };

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  const loadsAtBoot = await page.evaluate(() => performance.getEntriesByType('navigation').length);
  await section(page, 'voice-input');

  // ── A ────────────────────────────────────────────────────────────────
  await until(page, () => document.querySelector('#set-streaming-engine option[value="server"]').textContent === 'Server (Deepgram)', 'A: the speech document never arrived');
  let r = await rows(page);
  assert(!r.keytermsOff && r.keytermsShown && !r.twoPassOff && !r.diarizeOff && !r.voiceOff && !r.liveDictationOff, `A: every Deepgram row is there: ${JSON.stringify(r)}`);
  assert(r.liveVoiceOff, 'A: Realtime is not offered without a live server');
  assert(!r.hint && !r.pointer, 'A: no explanation line and no pointer row when nothing is hidden in Settings');
  assert(await page.evaluate(() => getComputedStyle(document.getElementById('speech-setup-row')).display === 'none'), 'A: the pointer row is really not on screen');
  assert(r.voices.length === 9 && r.voices[0] === 'aura-2-thalia-en' && r.ttsEngine === 'Server (Deepgram Aura)', `A: the picker lists the Aura voices: ${r.voices.length} ${r.ttsEngine}`);
  // The user's own values under Deepgram: a key term and a voice.
  await page.fill('#set-stt-keyterms', 'redacted');
  await page.press('#set-stt-keyterms', 'Enter');
  await until(page, () => [...document.querySelectorAll('#keyterms-chips > *')].some((c) => /redacted/.test(c.textContent)), 'A: the key term chip never appeared');
  await pickVoice(page, 'aura-2-luna-en');
  await pollUntil(page, async () => (await import('/build/settings.mjs')).get().voice === 'aura-2-luna-en', undefined, { timeout: 8_000, label: 'A: voice not stored' });
  log('A Deepgram: all rows, Aura voices ✓');

  // ── B ────────────────────────────────────────────────────────────────
  await section(page, 'agent');
  await openVoiceServices(page);
  await saveKey(page, 'stt', 'openai', 'sk-oa-good');
  // Behind the wizard, already: no reload, no reopening Settings.
  await until(page, () => document.querySelector('.row[data-speech-needs="keyterms"]').classList.contains('speech-off'), 'B: the key terms row did not go when the provider changed');
  r = await rows(page);
  assert(r.keytermsOff && r.diarizeOff && !r.twoPassOff && !r.liveDictationOff, `B: key terms and speaker labels go, the rest stays: ${JSON.stringify(r)}`);
  assert(r.hint && !r.pointer && r.sttEngine === 'Server (OpenAI)', `B: one line says why; the engine names the service: ${JSON.stringify([r.hint, r.sttEngine])}`);
  assert(r.chips.includes('redacted'), 'B: the key term is kept while its row is hidden');
  let send = await wouldSend(page);
  assert(send.keyterms === false && send.diarize === false, `B: nothing unsupported is sent: ${JSON.stringify(send)}`);
  assert((await stored(page)).diarize !== false, 'B: the stored speaker-labels default is untouched');
  await closeWizard(page);
  await section(page, 'voice-input');
  assert(await page.evaluate(() => getComputedStyle(document.querySelector('.row[data-speech-needs="keyterms"]')).display === 'none'), 'B: hidden, not greyed');
  assert(await page.evaluate(() => { const h = document.getElementById('speech-depends-hint'); return getComputedStyle(h).display !== 'none' && /Some options depend on your voice service\./.test(h.textContent); }), 'B: the explanation line is visible in the Voice section');
  // The line's link opens Voice services.
  await page.click('#speech-depends-open');
  await wizardOpen(page);
  await onStep(page, 'speech', 'options');
  log('B provider switched in the step: rows follow without a reload; values kept, not sent ✓');

  // ── C ────────────────────────────────────────────────────────────────
  // The OpenAI key is already saved for speech to text: one tap, no retyping.
  await useSaved(page, 'tts', 'openai');
  await until(page, () => document.getElementById('set-voice').dataset.voiceProvider === 'openai', 'C: the picker did not follow the text-to-speech provider');
  r = await rows(page);
  assert(r.voices[0] === '' && r.voices.includes('cedar') && !r.voices.some((v) => v.startsWith('aura-')) && r.voice === '' && r.ttsEngine === 'Server (OpenAI)',
    `C: the picker lists the current provider's voices, starting on its default: ${JSON.stringify([r.voices.slice(0, 3), r.voice, r.ttsEngine])}`);
  send = await wouldSend(page);
  assert(send.callVoice === '', `C: the Aura choice is not sent to another provider: ${send.callVoice}`);
  await closeWizard(page);
  await section(page, 'voice-output');
  await pickVoice(page, 'cedar');
  await pollUntil(page, async () => (await import('/build/settings.mjs')).get().ttsVoices?.openai === 'cedar', undefined, { timeout: 8_000, label: 'C: per-provider voice not stored' });
  let st = await stored(page);
  assert(st.voice === 'aura-2-luna-en', `C: choosing a voice here does not overwrite the Aura choice: ${JSON.stringify(st)}`);
  assert((await wouldSend(page)).callVoice === 'cedar', 'C: calls ask for this provider\'s voice');
  // Back to Deepgram (both keys are saved: one tap each): its values return.
  await section(page, 'agent');
  await openVoiceServices(page);
  await useSaved(page, 'stt', 'deepgram');
  await useSaved(page, 'tts', 'deepgram_aura');
  await until(page, () => document.getElementById('set-voice').dataset.voiceProvider === 'deepgram_aura' && !document.querySelector('.row[data-speech-needs="keyterms"]').classList.contains('speech-off'), 'C: rows did not come back with Deepgram');
  r = await rows(page);
  assert(r.voice === 'aura-2-luna-en' && r.chips.includes('redacted') && !r.diarizeOff && !r.hint, `C: the vocabulary and the voice are back: ${JSON.stringify([r.voice, r.chips, r.diarizeOff, r.hint])}`);
  send = await wouldSend(page);
  assert(send.keyterms && send.callVoice === 'aura-2-luna-en', `C: and are sent again: ${JSON.stringify(send)}`);
  // …and the other provider's choice is still there when it returns.
  await useSaved(page, 'tts', 'openai');
  await until(page, () => document.getElementById('set-voice').value === 'cedar', 'C: the per-provider voice did not round-trip');
  log('C voice picker per provider; choices round-trip ✓');

  // ── D ────────────────────────────────────────────────────────────────
  await openVoiceCard(page, 'live', 'realtime');
  await page.fill(`${CARD} input[name="url"]`, 'ws://192.168.1.20:8000/v1/realtime');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech', 'options');
  await until(page, () => document.querySelector('#call-mode-menu [data-call-style="realtime"]').hidden === false, 'D: Realtime did not appear in the call menu');
  await closeWizard(page);
  assert(await page.evaluate(() => performance.getEntriesByType('navigation').length) === loadsAtBoot && page.url().includes('debug=1'), 'B–D happened without a reload');
  log('D live server set up: Realtime offered in the call menu ✓');

  // ── E ────────────────────────────────────────────────────────────────
  mock.setSetup({ needs_setup: false, speech: { connected: false } });
  await waitForReady(page);
  await section(page, 'voice-input');
  await until(page, () => !document.getElementById('speech-setup-row').hidden, 'E: the pointer row never showed');
  const none = await page.evaluate(() => {
    const vis = (el) => getComputedStyle(el).display !== 'none';
    return {
      input: [...document.querySelectorAll('.settings-group[data-section="voice-input"] > .row')].filter(vis).map((x) => x.id),
      output: vis(document.querySelector('.settings-group[data-section="voice-output"]')),
      phrases: vis(document.querySelector('.settings-group[data-section="voice-phrases"]')),
      hint: vis(document.getElementById('speech-depends-hint')),
      more: [...document.querySelectorAll('.settings-group[data-section="voice-input"] .settings-advanced-hint')].some(vis),
      text: document.getElementById('speech-setup-row').innerText.replace(/\s+/g, ' '),
    };
  });
  assert(none.input.join() === 'speech-setup-row' && !none.output && !none.phrases && !none.hint && !none.more, `E: one row, not a page of dead controls: ${JSON.stringify(none)}`);
  assert(/no voice service is set up yet/i.test(none.text) && /Set up/.test(none.text), `E: the row says what to do: ${none.text}`);
  await page.click('#speech-setup-open');
  await wizardOpen(page);
  await onStep(page, 'speech', 'options');
  assert(await page.$eval(CARD, (c) => /Voice services/.test(c.querySelector('.setup-title').textContent)), 'E: the row opens Voice services');
  log('E nothing set up: a single row to Voice services ✓');
}
