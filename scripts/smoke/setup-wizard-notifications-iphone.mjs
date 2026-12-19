// Notifications step on an iPhone browser tab: Web Push only exists for a
// Home Screen app there, so the step explains how to add Parley to the Home
// Screen instead of showing a button that could never work.
import { waitForReady, assert } from './lib.mjs';
import { CARD, wizardOpen, wizardClosed, onStep, cardText } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-notifications-iphone';
export const DESCRIPTION = 'Setup wizard: iPhone Safari tab gets the Add to Home Screen explanation, not a dead "Turn on notifications" button';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: true, speech: { connected: true } }); }

export default async function run({ page, log }) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1' });
    Object.defineProperty(navigator, 'platform', { get: () => 'iPhone' });
  });
  await waitForReady(page);
  await wizardOpen(page);
  await page.click(`${CARD} .setup-option[data-option="openai"]`);
  await onStep(page, 'chat', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-proj-good');
  await page.click(`${CARD} [data-role="connect"]`);
  // Voice is already set up on this box: the step shows what is connected and the way on.
  await onStep(page, 'speech', 'options');
  assert(/Connected: OpenAI · gpt-6-astra/.test(await cardText(page)), 'the model confirmation heads the voice step');
  await page.click(`${CARD} [data-role="continue"]`);
  await onStep(page, 'notifications', 'notifications-ios-install');
  const text = await cardText(page);
  assert(/Home Screen/.test(text) && /Add to Home Screen/.test(text) && /Step 3 of 3/.test(text), `the explanation: ${text}`);
  assert((await page.$(`${CARD} [data-role="notifications-on"]`)) === null, 'no dead "Turn on notifications" button');
  log('iPhone tab: explains Add to Home Screen ✓');

  await page.click(`${CARD} [data-role="continue"]`);
  await onStep(page, 'done', 'done');
  const summary = await page.$$eval(`${CARD} .setup-summary-row`, (rows) => rows.map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
  assert(summary.join('|') === 'Model OpenAI · gpt-6-astra|Voice Speech to text: Deepgram · Text to speech: Deepgram Aura · Live voice: off|Notifications Off', `summary: ${summary.join('|')}`);
  await page.click(`${CARD} [data-role="finish"]`);
  await wizardClosed(page);
  log('finishes without notifications ✓');
}
