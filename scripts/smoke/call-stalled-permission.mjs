import { waitForReady, resetServerSettings } from './lib.mjs';
import { installFakePeer } from './lib-callround.mjs';

export const DESCRIPTION = 'End and offer failure both return calls to idle during a microphone prompt';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export { MOCK_SETUP } from './live-call-review-fixes.mjs';

export default async function run({ page }) {
  await installFakePeer(page);
  await resetServerSettings(page, { realtime: true, dictateRealtime: true, streamingEngine: 'server' });
  await waitForReady(page);
  let failOffer = false;
  await page.route('**/api/rtc/offer', route => {
    if (failOffer) return route.fulfill({ status: 503, body: 'busy' });
  });
  for (const attempt of ['live', 'turn-based', 'failure']) {
    failOffer = attempt === 'failure';
    await page.evaluate(live => {
      localStorage.setItem('parley.callStyle.v2', live ? 'realtime' : 'turn-based');
      localStorage.setItem('parley.liveRecordingNoticeSeen', '1');
      window.dispatchEvent(new CustomEvent('parley:settings-changed'));
      navigator.mediaDevices.getUserMedia = () => new Promise((_, reject) => {
        window.dismissPrompt = () => reject(new DOMException('dismissed', 'NotAllowedError'));
      });
    }, attempt === 'live');
    await page.click('#btn-call');
    await page.waitForFunction(() => !!window.dismissPrompt, null, { timeout: 6000 });
    if (failOffer) {
      await page.waitForFunction(() => /Call error: offer 503/.test(document.querySelector('#status-text').textContent));
    } else {
      const end = attempt === 'live' ? '#btn-call.hang-up' : '#call-pill-end';
      await page.click(end, { timeout: 6000 });
    }
    await page.waitForSelector('#btn-call:enabled:not(.in-call)', { timeout: 5000 });
    await page.waitForSelector('#call-pill-end', { state: 'hidden' });
    // The browser owns the prompt. Settle it before the next acquire.
    await page.evaluate(() => { window.dismissPrompt(); delete window.dismissPrompt; });
  }
}
