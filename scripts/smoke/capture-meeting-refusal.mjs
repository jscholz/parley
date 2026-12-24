import assert from 'node:assert/strict';
import { waitForReady } from './lib.mjs';
import { installMeetingPeer } from './capture-meeting-live.mjs';
export { MOCK_SETUP } from './capture-meeting-live.mjs';

export const DESCRIPTION = 'Refused video and agent selection does not affect the next plain recording';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export default async function run({ page }) {
  await waitForReady(page);
  await page.click('#btn-new-chat-header');
  await page.waitForSelector('#empty-chat-record');
  await installMeetingPeer(page);
  await page.click('#meeting-options');
  await page.click('#meeting-video');
  await page.click('#meeting-agent > button');
  await page.click('#meeting-agent [data-value=addressed]');
  await page.keyboard.press('Escape');
  await page.evaluate(async () => {
    const mic = await import('/build/audio/shared/capture.mjs');
    await mic.acquire('listen', {});
  });
  await page.click('#empty-chat-record');
  await page.waitForSelector('.toast.visible .toast-text:text-matches("Finish using the microphone")');
  await page.evaluate(async () => (await import('/build/audio/shared/capture.mjs')).release('listen'));
  await page.evaluate(async () => (await import('/build/capture/pill.mjs')).startMeetingHere());
  await page.waitForSelector('#meeting-controls:visible');
  assert.equal(await page.getAttribute('#meeting-camera', 'aria-pressed'), 'false');
  assert.equal(await page.getAttribute('#meeting-invite', 'aria-pressed'), 'false');
  await page.click('#capture-pill-stop');
}
