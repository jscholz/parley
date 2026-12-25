// Dictation during a microphone prompt that never answers: it stays out of
// the call UI, ✕ gives the start up, and a new tap starts again (the shared
// capture slot is freed, not held by the abandoned prompt).
//
// Ported 2026-12-24 from the WebRTC fake peer to the local-first path: live
// dictation no longer opens a peer, so the stall is the getUserMedia prompt
// itself; the dictation socket is mocked (and refused) so the link's
// parallel attempts stay inside the sandbox.
import { waitForReady, resetServerSettings, assert, pollUntil } from './lib.mjs';
import { installDictationBridge } from './lib-dictation-socket.mjs';

export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export { MOCK_SETUP } from './live-call-review-fixes.mjs';

export const DESCRIPTION = 'Dictation stays out of call UI and can be cancelled and restarted during a mic prompt';

export default async function run({ page }) {
  await installDictationBridge(page, { admit: 'refuse' });
  await resetServerSettings(page, { streamingEngine: 'server', dictateRealtime: true });
  await waitForReady(page);
  await page.evaluate(async () => {
    const settings = await import('/build/settings.mjs');
    settings.set('dictateRealtime', true);
    window.__gumCalls = 0;
    navigator.mediaDevices.getUserMedia = () => { window.__gumCalls++; return new Promise(() => {}); };
  });
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => { window.__micDispatch('tap'); });
    await pollUntil(page, (n) => window.__gumCalls > n && !!document.querySelector('.dictation-bar[data-mode="live"]'), i,
      { timeout: 5_000, label: `round ${i + 1}: the start never reached the microphone prompt` });
    assert(await page.evaluate(() => document.querySelector('#call-pill').hidden &&
      !document.querySelector('#btn-call.active, #btn-mic:disabled')), 'dictation showed call UI');
    // Round 1: ✕. Round 2: Esc (the same give-up while still starting).
    if (i === 0) await page.click('.dictation-bar .memo-cancel');
    else await page.keyboard.press('Escape');
    await pollUntil(page, async () => {
      const capture = await import('/build/audio/shared/capture.mjs');
      return !capture.currentOwner() && !capture.meetingBlocks(true)
        && !document.querySelector('.dictation-bar, #btn-mic.active, #btn-call.active, #btn-mic:disabled, #call-pill:not([hidden])');
    }, undefined, { timeout: 5_000, label: `round ${i + 1}: ${i ? 'Esc' : '✕'} did not give the start up` });
    const status = await page.evaluate(() => document.getElementById('status-text')?.textContent ?? '');
    assert(!/Dictate (failed|error)/.test(status), `round ${i + 1}: a cancelled start is not an error, got "${status}"`);
  }
}
