import { waitForReady, assert } from './lib.mjs';
import { installFakePeer } from './lib-callround.mjs';

export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export { MOCK_SETUP } from './live-call-review-fixes.mjs';

export const DESCRIPTION = 'Late microphone failures remain visible after turn-based calls close';

export default async function run({ page }) {
  await installFakePeer(page);
  await waitForReady(page);
  for (const mode of ['talk', 'stream']) {
    await page.evaluate(async mode => {
      const controls = await import('/build/audio/realtime/controls.mjs');
      navigator.mediaDevices.getUserMedia = () => new Promise((resolve, reject) => {
        window.failMic = () => mode === 'talk'
          ? reject(new DOMException('Denied', 'NotAllowedError'))
          : resolve(new MediaStream());
      });
      await controls.openCall(mode);
      window.failMic();
    }, mode);
    await page.waitForFunction(() => window.__TEST_FAKE_PC__.connectionState === 'closed');
    assert(await page.locator('#status-text').evaluate(el => /^Call (failed|error:)/.test(el.textContent)),
      mode + ' lost the failure message');
  }
}
