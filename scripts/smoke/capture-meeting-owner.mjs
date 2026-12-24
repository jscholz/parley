import { pollUntil, waitForReady } from './lib.mjs';
import { installMeetingPeer } from './capture-meeting-live.mjs';
export { MOCK_SETUP } from './capture-meeting-live.mjs';

export const DESCRIPTION = 'Meeting keeps its recorder and agent through reconnect, dictation, memo and typed send';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export default async function run({ page }) {
  await waitForReady(page);
  await page.click('#btn-new-chat-header');
  await page.waitForSelector('#empty-chat-record');
  await installMeetingPeer(page);
  await page.route('**/api/rtc/offer', route => route.fulfill({ json: { type: 'answer', sdp: 'mock', peer_id: 'agent' } }));
  await page.route('**/api/rtc/close', route => route.fulfill({ json: {} }));
  await page.click('#meeting-options');
  await page.click('#meeting-agent > button');
  await page.click('#meeting-agent [data-value=addressed]');
  await page.keyboard.press('Escape');
  await page.click('#empty-chat-record');
  await page.waitForSelector('#agent-presence:visible');
  await page.waitForSelector('#capture-pill .meeting-status:text-is("Live transcript")');
  const track = await page.evaluateHandle(async () =>
    (await import('/build/audio/shared/capture.mjs')).getActiveStream().getAudioTracks()[0]);
  const segment = () => page.waitForResponse(r => /\/captures\/[^/]+\/segments\/\d+$/.test(r.url()) && r.ok(), { timeout: 12000 });
  await segment();
  async function exercise(paused) {
    await page.evaluate(() => { document.querySelector('#call-dropped-banner').hidden = false; });
    for (const attempt of ['reconnect', 'tap', 'hold', 'direct call']) {
      // Each press must produce its own refusal, even within a toast's lifetime.
      await page.evaluate(() => document.querySelector('.toast.visible')?.classList.remove('visible'));
      const toast = page.locator('.toast.visible .toast-text').filter({ hasText: 'Stop the meeting recording' }).first();
      if (attempt === 'reconnect') await page.click('#call-dropped-reconnect');
      else if (attempt === 'direct call') {
        await page.evaluate(async () => (await import('/build/audio/realtime/controls.mjs')).openCall('live'));
      } else {
        await page.dispatchEvent('#btn-mic', 'pointerdown', { pointerId: 1, isPrimary: true });
        if (attempt === 'hold') await page.waitForTimeout(650);
        await page.dispatchEvent('#btn-mic', 'pointerup', { pointerId: 1, isPrimary: true });
      }
      await toast.waitFor({ timeout: 3000 });
      await page.waitForSelector('#agent-presence', { state: paused ? 'hidden' : 'visible', timeout: 2000 });
      await page.waitForFunction(() => !document.querySelector('#btn-mic.active')
        && !/^(Dictating|Recording —|Call error|Requesting mic|Connecting)/.test(document.querySelector('#status-text').textContent), null, { timeout: 2000 });
    }
    await page.fill('#composer-input', paused ? 'A note while paused' : 'A note during the meeting');
    await page.click('#composer-send');
    await page.waitForFunction(() => !document.querySelector('#composer-input').value);
    if (paused) {
      await page.waitForSelector('#capture-pill.paused');
      await pollUntil(page, async () => !(await import('/build/audio/shared/capture.mjs')).getActiveStream());
    } else {
      await pollUntil(page, async t => t.readyState === 'live'
        && t === (await import('/build/audio/shared/capture.mjs')).getActiveStream()?.getAudioTracks()[0], track);
      await segment();
      await page.waitForSelector('#agent-presence:visible');
    }
  }
  await exercise(false);
  await page.click('#capture-pill-pause');
  await page.waitForSelector('#capture-pill.paused');
  await exercise(true);
  // Exercise a conflicting acquisition from outside the UI during pause.
  await page.evaluate(async () => {
    const mic = await import('/build/audio/shared/capture.mjs');
    await mic.acquire('listen', {});
  });
  await page.click('#capture-pill-pause');
  await page.waitForSelector('.toast.visible .toast-text:text-matches("Finish using the microphone")');
  await page.waitForSelector('#capture-pill.paused');
  await page.evaluate(async () => {
    const mic = await import('/build/audio/shared/capture.mjs');
    if (mic.currentOwner() !== 'listen') throw Error('resume displaced Listen');
    mic.release('listen');
  });
  await page.click('#capture-pill-pause');
  await page.waitForSelector('#agent-presence:visible');
  await segment();
  await page.click('#capture-pill-stop');
}
