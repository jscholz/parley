import { waitForReady, resetServerSettings, assert } from './lib.mjs';
import { installFakePeer } from './lib-callround.mjs';

export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export { MOCK_SETUP } from './live-call-review-fixes.mjs';

export const DESCRIPTION = 'Dictation stays out of call UI and can be cancelled and restarted during a mic prompt';

export default async function run({ page }) {
  await installFakePeer(page);
  await resetServerSettings(page, { streamingEngine: 'server', dictateRealtime: true });
  await waitForReady(page);
  await page.evaluate(async () => {
    const settings = await import('/build/settings.mjs');
    settings.set('dictateRealtime', true);
    navigator.mediaDevices.getUserMedia = () => new Promise(() => {});
    RTCPeerConnection.prototype.setRemoteDescription = function () { this.answered = true; };
  });
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => { window.__micDispatch('tap'); });
    await page.waitForFunction(() => window.__TEST_FAKE_PC__?.answered);
    await page.evaluate(() => window.__TEST_FAKE_PC__._setConnectionState('connected'));
    assert(await page.evaluate(() => document.querySelector('#call-pill').hidden &&
      !document.querySelector('#btn-call.active, #btn-mic:disabled')), 'dictation showed call UI');
    await page.click('.dictation-bar .memo-cancel');
    await page.waitForFunction(() => window.__TEST_FAKE_PC__.connectionState === 'closed' &&
      !document.querySelector('.dictation-bar, #btn-mic.active, #btn-call.active, #btn-mic:disabled, #call-pill:not([hidden])'));
    await page.evaluate(() => { window.__TEST_FAKE_PC__ = null; });
  }
}
