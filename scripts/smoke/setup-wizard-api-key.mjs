// The happy path: pick a pay-as-you-go option, paste a key, watch it verify,
// then walk the optional steps and land on the normal chat screen.
import { waitForReady, assert } from './lib.mjs';
import { W, CARD, wizardOpen, wizardClosed, onStep, cardText, recordStatus, skipToDone } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-api-key';
export const DESCRIPTION = 'Setup wizard: OpenRouter key → verifying → connected → voice → notifications → done → chat';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: true }); }

export default async function run({ page, log, mock }) {
  await recordStatus(page);
  await waitForReady(page);
  await wizardOpen(page);
  await page.click(`${CARD} .setup-option[data-option="openrouter"]`);
  await onStep(page, 'chat', 'form');
  const field = await page.$eval(`${CARD} input[name="api_key"]`, (i) => ({ type: i.type, autocomplete: i.autocomplete, focused: document.activeElement === i }));
  assert(field.type === 'password' && field.autocomplete === 'new-password' && field.focused, `secret field: ${JSON.stringify(field)}`);
  assert(await page.$eval(`${CARD} .setup-link`, (a) => a.href === 'https://openrouter.ai/keys' && a.target === '_blank'), 'the help link opens away from the app');

  // An empty required field is caught locally.
  await page.click(`${CARD} [data-role="connect"]`);
  await page.waitForFunction((sel) => /API key is required/.test(document.querySelector(`${sel} .setup-status`)?.textContent || ''), CARD, { timeout: 8_000, polling: 100 });
  assert(!mock.getSetupLog().some((r) => r.route === 'connect'), 'no request without the key');

  await page.fill(`${CARD} input[name="api_key"]`, 'sk-or-v1-good-key');
  await page.selectOption(`${CARD} select.setup-input`, 'openai/gpt-6-astra');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech');
  const seen = await page.evaluate(() => window.__setupStatus);
  assert(seen.some((t) => /Checking the key with OpenRouter/.test(t)), `the verifying state was shown: ${JSON.stringify(seen)}`);
  const sent = mock.getSetupLog().filter((r) => r.route === 'connect');
  assert(sent.length === 1 && sent[0].option_id === 'openrouter' && sent[0].model === 'openai/gpt-6-astra' && sent[0].fields.join() === 'api_key',
    `connect request: ${JSON.stringify(sent)}`);
  assert(/Connected: OpenRouter · openai\/gpt-6-astra/.test(await cardText(page)), 'the next step confirms what was connected');
  assert(!(await page.content()).includes('sk-or-v1-good-key'), 'the key is gone from the page once the screen changes');
  log('key → verifying → connected ✓');

  // Voice: optional. A rejected key shows the provider's words; a good one moves on.
  assert(/Step 2 of 3/.test(await cardText(page)) && /Voice/.test(await cardText(page)), 'step 2 is Voice');
  await page.fill(`${CARD} input[name="api_key"]`, 'dg-invalid');
  await page.click(`${CARD} [data-role="connect"]`);
  await page.waitForFunction((sel) => /Invalid credentials\./.test(document.querySelector(`${sel} .setup-status`)?.textContent || ''), CARD, { timeout: 8_000, polling: 100 });
  await page.fill(`${CARD} input[name="api_key"]`, 'dg-good-key');
  await page.click(`${CARD} [data-role="connect"]`);
  await page.waitForFunction((sel) => { const s = document.querySelector(sel)?.dataset.step; return s === 'notifications' || s === 'done'; }, CARD, { timeout: 10_000, polling: 100 });
  log('voice key saved ✓');

  await skipToDone(page);
  await onStep(page, 'done', 'done');
  const summary = await page.$$eval(`${CARD} .setup-summary-row`, (rows) => rows.map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
  assert(/^Model OpenRouter · openai\/gpt-6-astra$/.test(summary[0]) && /^Voice Deepgram$/.test(summary[1]) && /^Notifications/.test(summary[2]),
    `summary: ${JSON.stringify(summary)}`);
  assert(/audio service restarts/.test(await cardText(page)), 'restart_required is said out loud');
  await page.click(`${CARD} [data-role="finish"]`);
  await wizardClosed(page);
  await page.waitForFunction(() => document.activeElement?.id === 'composer-input', null, { timeout: 8_000, polling: 100 });

  // The gate is off: a send goes out and the wizard stays away.
  await page.fill('#composer-input', 'first message');
  await page.evaluate(() => document.getElementById('composer-send')?.click());
  await page.waitForFunction(() => document.getElementById('composer-input')?.value === '', null, { timeout: 8_000, polling: 100 });
  assert(await page.$eval(W, (o) => o.hidden), 'the wizard does not come back after setup');
  log('lands on the chat screen, sends are free ✓');
}
