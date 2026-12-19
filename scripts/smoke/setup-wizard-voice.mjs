// Step 2, Voice — the owner's walk-through 2026-12-19: "The page just says
// add a voice key. It doesn't say what service it goes to. This menu should
// have a list of options … speech to text and text to speech, and duplex.
// And this should be the right arrow expand thing, just like in the
// previous screen."
//
// The step is a list of option cards grouped by slot, declared by the
// server's speech catalogue: Deepgram under Speech to text AND Text to
// speech (one key serves both), and Live voice entries that are declared
// but not available — visibly disabled, not clickable, no key form.
import { waitForReady, assert } from './lib.mjs';
import { CARD, wizardOpen, onStep, cardText } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-voice';
export const DESCRIPTION = 'Setup wizard voice step: grouped service cards (speech to text, text to speech, live voice), Deepgram form names the service, one key connects both slots, live voice shown as coming soon';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: true }); }

const groupsOf = (page) => page.$$eval(`${CARD} .setup-group`, (els) => els.map((g) => ({
  id: g.dataset.group, title: g.querySelector('.setup-group-title')?.textContent,
  rows: [...g.querySelectorAll('.setup-option')].map((o) => ({
    id: o.dataset.option, tag: o.tagName, label: o.querySelector('.setup-option-label')?.textContent,
    chevron: !!o.querySelector(':scope > .setup-glyph'), disabled: o.getAttribute('aria-disabled') === 'true',
    note: o.querySelector('.setup-option-tag')?.textContent || null, connected: o.dataset.connected === '1',
  })),
})));

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await wizardOpen(page);
  await page.click(`${CARD} .setup-option[data-option="openai"]`);
  await onStep(page, 'chat', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-proj-good');
  await page.click(`${CARD} [data-role="connect"]`);

  // 1. A list of cards, like step 1 — not a bare key field.
  await onStep(page, 'speech', 'options');
  const head = await cardText(page);
  assert(/Step 2 of 3/.test(head) && /Connected: OpenAI · gpt-6-astra/.test(head), `step header keeps the model confirmation: ${head.slice(0, 160)}`);
  assert(await page.$$eval(`${CARD} input`, (i) => i.length) === 0, 'no key field on the list');
  const g = await groupsOf(page);
  assert(g.map((x) => `${x.id}:${x.title}`).join('|') === 'stt:Speech to text|tts:Text to speech|live:Live voice', `groups in order: ${JSON.stringify(g.map((x) => x.title))}`);
  for (const slot of [g[0], g[1]]) {
    assert(slot.rows.length === 1 && slot.rows[0].id === 'deepgram' && slot.rows[0].label === 'Deepgram' && slot.rows[0].tag === 'BUTTON'
      && slot.rows[0].chevron && !slot.rows[0].disabled && !slot.rows[0].connected, `${slot.title}: one Deepgram card with the chevron: ${JSON.stringify(slot.rows)}`);
  }
  assert(/One Deepgram key covers both speech to text and text to speech/.test(head), 'the card says one key serves both');
  assert(g[2].rows.map((r) => r.label).join('|') === 'On this machine (local duplex)|Gemini Live|OpenAI Realtime', `live voice entries: ${JSON.stringify(g[2].rows.map((r) => r.label))}`);
  assert(g[2].rows.every((r) => r.disabled && r.note === 'Coming soon' && r.tag !== 'BUTTON' && !r.chevron), `live voice is declared but not available: ${JSON.stringify(g[2].rows)}`);
  log('grouped cards: Deepgram under both slots, live voice coming soon ✓');

  // 2. A "coming soon" row cannot be opened and collects nothing.
  await page.click(`${CARD} .setup-option[data-option="gemini-live"]`);
  await page.click(`${CARD} .setup-option[data-option="openai-realtime"]`);
  await page.waitForTimeout(300);
  const still = await page.$eval(CARD, (c) => ({ view: c.dataset.view, inputs: c.querySelectorAll('input').length }));
  assert(still.view === 'options' && still.inputs === 0, `clicking a disabled row does nothing: ${JSON.stringify(still)}`);
  assert(!mock.getSetupLog().some((r) => r.route === 'speech'), 'no speech request for an unavailable option');
  log('unavailable rows are inert ✓');

  // 3. The form names the service.
  await page.click(`${CARD} .setup-group[data-group="tts"] .setup-option[data-option="deepgram"]`);
  await onStep(page, 'speech', 'form');
  const form = await page.$eval(CARD, (c) => ({
    title: c.querySelector('.setup-title')?.textContent, lead: c.querySelector('.setup-lead')?.textContent,
    label: c.querySelector('.setup-field-label')?.textContent, type: c.querySelector('input[name="api_key"]')?.type,
    help: c.querySelector('.setup-link')?.href, helpText: c.querySelector('.setup-link')?.textContent, back: !!c.querySelector('[data-role="back"]'),
  }));
  assert(form.title === 'Deepgram' && /covers both speech to text and text to speech/.test(form.lead || '') && form.label === 'Deepgram API key'
    && form.type === 'password' && form.help === 'https://console.deepgram.com/' && form.helpText === 'Get a key' && form.back, `the form: ${JSON.stringify(form)}`);

  // A key the service rejects: its words, and the form stays.
  await page.fill(`${CARD} input[name="api_key"]`, 'dg-invalid');
  await page.click(`${CARD} [data-role="connect"]`);
  await page.waitForFunction((sel) => { const s = document.querySelector(`${sel} .setup-status`); return s?.dataset.tone === 'error' && s.textContent.trim() === 'Invalid credentials.'; }, CARD, { timeout: 10_000, polling: 100 });
  log('form names Deepgram; a rejected key shows the service\'s words ✓');

  // 4. A good key connects BOTH slots; the list says so, and says what needs a restart.
  await page.fill(`${CARD} input[name="api_key"]`, 'dg-good-key');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech', 'options');
  await page.waitForFunction((sel) => document.querySelectorAll(`${sel} .setup-option[data-connected="1"]`).length === 2, CARD, { timeout: 10_000, polling: 100 });
  const after = await groupsOf(page);
  assert(after[0].rows[0].connected && after[1].rows[0].connected && after[2].rows.every((r) => !r.connected), `both slots connected: ${JSON.stringify(after.map((x) => x.rows.map((r) => r.connected)))}`);
  const text = await cardText(page);
  assert(/Deepgram connected for speech to text and text to speech\./.test(text), `the confirmation: ${text.slice(0, 240)}`);
  assert((await page.$(`${CARD} [data-role="restart-note"]`)) !== null && /once the audio service restarts/.test(text), 'restart_required is said on the list');
  assert(!(await page.content()).includes('dg-good-key'), 'the key is gone from the page');
  const sent = mock.getSetupLog().filter((r) => r.route === 'speech');
  assert(sent.length === 2 && sent.every((r) => r.option_id === 'deepgram' && r.fields.join() === 'api_key'), `speech requests: ${JSON.stringify(sent)}`);
  assert((await page.$(`${CARD} [data-role="skip"]`)) === null, 'with something connected the way on is Continue, not Skip');
  log('one key → both slots connected, restart said out loud ✓');

  // 5. A connected card opens to replace the key; Continue moves on.
  await page.click(`${CARD} .setup-group[data-group="stt"] .setup-option[data-option="deepgram"]`);
  await onStep(page, 'speech', 'form');
  assert(/A key is already saved\. Enter a new one to replace it\./.test(await cardText(page)), 'the form says a key is already saved');
  await page.click(`${CARD} [data-role="back"]`);
  await onStep(page, 'speech', 'options');
  await page.click(`${CARD} [data-role="continue"]`);
  await page.waitForFunction((sel) => { const s = document.querySelector(sel)?.dataset.step; return s === 'notifications' || s === 'done'; }, CARD, { timeout: 10_000, polling: 100 });
  log('connected card can be changed; Continue moves on ✓');
}
