// Subscription sign-in: the screen shows a short code and a link, the user
// approves on any device, and the wizard notices by itself. Cancel tells the
// backend; a refused sign-in says so and offers another go.
import { waitForReady, assert } from './lib.mjs';
import { CARD, wizardOpen, onStep, cardText } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-device-code';
export const DESCRIPTION = 'Setup wizard: ChatGPT device-code screen (code, copy, open sign-in page, live status), cancel, failure, completion';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: true }); }

const codeShown = (page) => page.waitForFunction((sel) => document.querySelector(`${sel} [data-role="user-code"]`)?.textContent === 'AFFT-6CGBM', CARD, { timeout: 10_000, polling: 100 });
const statusIs = (page, re) => page.waitForFunction(([sel, src]) => new RegExp(src).test(document.querySelector(`${sel} .setup-status`)?.textContent || ''), [CARD, re.source], { timeout: 10_000, polling: 100 });

export default async function run({ page, log, mock, ctx }) {
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  await page.addInitScript(() => {
    window.__opened = [];
    window.open = (url, target, features) => { window.__opened.push({ url: String(url), target, features }); return null; };
  });
  await waitForReady(page);
  const startUrl = page.url();
  await wizardOpen(page);

  // 1. The code and the link appear; nothing is typed.
  await page.click(`${CARD} .setup-option[data-option="chatgpt"]`);
  await onStep(page, 'chat', 'device');
  await codeShown(page);
  await statusIs(page, /Waiting for you to approve the sign-in/);
  await page.waitForFunction((sel) => /The code expires in 1[45]:\d\d\./.test(document.querySelector(`${sel} .setup-expiry`)?.textContent || ''), CARD, { timeout: 8_000, polling: 100 });
  assert(await page.$$eval(`${CARD} input`, (i) => i.length) === 0, 'no form on the sign-in screen');
  const big = await page.$eval(`${CARD} [data-role="user-code"]`, (e) => parseFloat(getComputedStyle(e).fontSize));
  assert(big >= 24, `the code is large: ${big}px`);
  await page.click(`${CARD} [data-role="open-signin"]`);
  const opened = await page.evaluate(() => window.__opened);
  assert(opened.length === 1 && opened[0].url === 'https://auth.openai.com/codex/device' && opened[0].target === '_blank', `sign-in page opened away from the app: ${JSON.stringify(opened)}`);
  assert(page.url() === startUrl, 'the app did not navigate');
  await page.click(`${CARD} [data-role="copy-code"]`);
  await page.waitForFunction((sel) => /Copied|Copy failed/.test(document.querySelector(`${sel} [data-role="copy-code"]`)?.textContent || ''), CARD, { timeout: 8_000, polling: 100 });
  log('code, link, countdown and live status ✓');

  // 2. Cancel: back to the options, and the backend is told.
  await page.click(`${CARD} [data-role="cancel-flow"]`);
  await onStep(page, 'chat', 'options');
  const flowsAfterCancel = await (async () => { for (let i = 0; i < 80; i++) { const f = mock.getSetupFlows(); if (f[0]?.status === 'cancelled') return f; await page.waitForTimeout(100); } return mock.getSetupFlows(); })();
  assert(flowsAfterCancel[0].status === 'cancelled', `the backend was told about the cancel: ${JSON.stringify(flowsAfterCancel.map((f) => f.status))}`);
  log('cancel stops the wait and informs the backend ✓');

  // 3. A refused sign-in is reported in the provider's words, with a way on.
  await page.click(`${CARD} .setup-option[data-option="chatgpt"]`);
  await codeShown(page);
  assert(mock.settleSetupFlow('error', { error: 'Login failed: access was denied by the user' }), 'a waiting flow to settle');
  await statusIs(page, /^Login failed: access was denied by the user$/);
  await page.waitForSelector(`${CARD} [data-role="retry"]`, { timeout: 8_000 });
  assert(await page.$eval(`${CARD} [data-role="open-signin"]`, (b) => b.disabled), 'the dead code cannot be used');
  log('refused sign-in reported verbatim ✓');

  // 4. Try again → approve elsewhere → the wizard moves on by itself.
  await page.click(`${CARD} [data-role="retry"]`);
  await codeShown(page);
  await statusIs(page, /Waiting for you to approve the sign-in/);
  assert(mock.settleSetupFlow('done'), 'a waiting flow to settle');
  await onStep(page, 'speech');
  assert(/Connected: ChatGPT · gpt-6-astra/.test(await cardText(page)), 'connected through the subscription');
  assert(mock.getSetupFlows().map((f) => f.status).join() === 'cancelled,error,done', `flows: ${mock.getSetupFlows().map((f) => f.status)}`);
  log('approval elsewhere completes the step ✓');
}
