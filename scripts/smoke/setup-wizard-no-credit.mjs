// A key the provider will not serve ("no credit") must fail BEFORE anything
// claims success: the provider's own words are shown verbatim, the form stays
// usable, and the user can go back and pick another option that works.
import { waitForReady, assert } from './lib.mjs';
import { CARD, wizardOpen, onStep, cardText } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-no-credit';
export const DESCRIPTION = 'Setup wizard: a "no credit" key shows the provider error verbatim and is recoverable (retry or another option)';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const WORDS = 'This OpenRouter key has no credit left. Add credit at openrouter.ai/settings/credits, then try again.';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: true }); }

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await wizardOpen(page);
  await page.click(`${CARD} .setup-option[data-option="openrouter"]`);
  await onStep(page, 'chat', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-or-v1-nocredit');
  await page.click(`${CARD} [data-role="connect"]`);
  await page.waitForFunction(([sel, words]) => {
    const s = document.querySelector(`${sel} .setup-status`);
    return s?.dataset.tone === 'error' && s.textContent.trim() === words && s.getAttribute('role') === 'alert';
  }, [CARD, WORDS], { timeout: 10_000, polling: 100 });
  const state = await page.$eval(CARD, (c) => ({ step: c.dataset.step, view: c.dataset.view,
    disabled: c.querySelector('[data-role="connect"]').disabled, key: c.querySelector('input[name="api_key"]').value }));
  assert(state.step === 'chat' && state.view === 'form' && !state.disabled && state.key === 'sk-or-v1-nocredit',
    `still on the form, ready for another try: ${JSON.stringify(state)}`);
  assert(mock.getSetup().needs_setup === true, 'nothing was connected');
  log('provider error shown verbatim, form still usable ✓');

  // Recover by choosing another option.
  await page.click(`${CARD} [data-role="back"]`);
  await onStep(page, 'chat', 'options');
  assert(!/no credit/.test(await cardText(page)), 'the old error does not follow the user back to the list');
  await page.click(`${CARD} .setup-option[data-option="openai"]`);
  await onStep(page, 'chat', 'form');
  assert(/gpt-6-astra/.test(await cardText(page)), 'a single-model option says what it starts on');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-proj-good');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech');
  assert(/Connected: OpenAI · gpt-6-astra/.test(await cardText(page)), 'the second option connected');
  const tried = mock.getSetupLog().filter((r) => r.route === 'connect').map((r) => r.option_id);
  assert(tried.join() === 'openrouter,openai', `two attempts: ${tried}`);
  log('recovered with another option ✓');
}
