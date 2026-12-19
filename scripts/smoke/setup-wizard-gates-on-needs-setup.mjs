// A box with no working chat model: the wizard opens by itself from what the
// backend declares (grouped options), hiding it keeps the gate armed (a send
// re-opens it and the text stays in the composer), and "Not now" lets go.
import { waitForReady, assert } from './lib.mjs';
import { W, CARD, wizardOpen, wizardClosed, onStep, cardText } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-gates-on-needs-setup';
export const DESCRIPTION = 'Setup wizard: opens when the backend says needs_setup, renders its grouped options, holds a send while unconfigured';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: true }); }

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await wizardOpen(page);
  await onStep(page, 'chat', 'options');
  const groups = await page.$$eval(`${CARD} .setup-group`, (els) => els.map((g) => ({
    title: g.querySelector('.setup-group-title')?.textContent,
    options: [...g.querySelectorAll('.setup-option')].map((o) => o.dataset.option),
  })));
  assert(JSON.stringify(groups) === JSON.stringify([
    { title: 'Pay as you go key', options: ['openrouter', 'openai', 'anthropic', 'gemini'] },
    { title: 'Sign in with a subscription', options: ['chatgpt'] },
    { title: 'Self-hosted', options: ['endpoint'] },
  ]), `grouped options from the status document: ${JSON.stringify(groups)}`);
  assert(/Step 1 of 3/.test(await cardText(page)), 'first-run shows its progress');
  const role = await page.$eval(CARD, (c) => [c.getAttribute('role'), c.getAttribute('aria-modal')].join());
  assert(role === 'dialog,true', `the card is a modal dialog: ${role}`);
  log('opens with the backend\'s grouped options ✓');

  // Escape hides it; the gate stays armed.
  await page.keyboard.press('Escape');
  await wizardClosed(page);
  await page.fill('#composer-input', 'hello there');
  await page.evaluate(() => document.getElementById('composer-send')?.click());
  await wizardOpen(page);
  await page.waitForFunction((sel) => /Your message is kept/.test(document.querySelector(sel)?.textContent || ''), CARD, { timeout: 8_000, polling: 100 });
  assert(await page.$eval('#composer-input', (i) => i.value) === 'hello there', 'the held message stays in the composer');
  assert(!mock.getSetupLog().some((r) => r.route === 'connect'), 'nothing was connected by a send');
  log('a send while unconfigured is held, not lost ✓');

  // "Not now" is the opt-out: the wizard closes and stays closed for this session.
  await page.click(`${CARD} [data-role="not-now"]`);
  await wizardClosed(page);
  await page.evaluate(() => document.getElementById('composer-send')?.click());
  await page.waitForFunction(() => document.getElementById('composer-input')?.value === '', null, { timeout: 8_000, polling: 100 });
  assert(await page.$eval(W, (o) => o.hidden), 'after "Not now" a send goes through without the wizard');
  log('"Not now" releases the gate ✓');
}
