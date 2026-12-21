import assert from 'node:assert/strict';
import { waitForReady } from './lib.mjs';

export const NAME = 'capture-meeting-live';
export const DESCRIPTION = 'Video meeting uses one capture, renders captions and keeps recording through WebRTC and frame upload failures';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.addChat('meeting-live-seed', { title: 'Seed', messages: [], lastActiveAt: Date.now() });
}

export default async function run({ page }) {
  await waitForReady(page);
  await page.click('#btn-new-chat-header');
  await page.waitForSelector('#empty-chat-record');
  const mode = value => page.locator(`[data-meeting-mode="${value}"]`);
  await mode('audio').click();
  assert.equal(await mode('audio').getAttribute('aria-pressed'), 'true');
  await mode('video').click();
  assert.equal(await mode('video').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => localStorage.getItem('parley.meetingMode')), 'video');

  // Keep the browser's real MediaRecorder, fake camera device and JPEG encoder.
  await page.evaluate(async () => {
    const caps = await import('/build/speechCapabilities.mjs');
    caps.set({ stt: { provider: 'mock', capabilities: ['live'] }, live: {}, read_aloud: {} });
    window.RTCPeerConnection = class {
      addTransceiver(track) { window.captionTrack = track; }
      createDataChannel() { return window.captionChannel = {}; }
      async createOffer() { return { type: 'offer', sdp: 'mock' }; }
      async setLocalDescription(desc) { this.localDescription = desc; }
      async setRemoteDescription() { window.captionChannel.onopen(); }
      close() {}
    };
  });
  let offer;
  await page.route('**/api/rtc/offer', route => {
    offer = route.request().postDataJSON();
    return route.fulfill({ json: { type: 'answer', sdp: 'mock', peer_id: 'captions' } });
  });
  await page.route('**/api/rtc/close', route => route.fulfill({ json: {} }));
  const frames = [];
  await page.route('**/api/parley/captures/*/frames?*', route => {
    const req = route.request();
    frames.push([req.url(), req.postDataBuffer()?.subarray(0, 2).toString('hex')]);
    return route.fulfill({ status: frames.length === 1 ? 503 : 200, json: {} });
  });
  await page.click('#empty-chat-record');
  await page.waitForSelector('#self-view:visible');
  await page.waitForSelector('#meeting-live .meeting-status:text-is("Live transcript")');
  assert.equal(offer.mode, 'stream');
  assert.equal(offer.captions_only, true);
  assert.ok(!offer.chat_id);
  const say = (text, is_final) => page.evaluate(ev => {
    window.captionChannel.onmessage({ data: JSON.stringify(ev) });
  }, { type: 'transcript', role: 'user', text, is_final });
  await say('Before', false);
  assert.equal(await page.textContent('.meeting-interim'), 'Before');
  await say('After correction', true);
  assert.equal(await page.textContent('.meeting-interim'), '');
  assert.equal(await page.textContent('.meeting-lines'), 'After correction');
  await page.evaluate(() => window.captionChannel.onclose());
  await page.waitForSelector('#meeting-live :text-is("Live transcript unavailable")');
  await page.waitForResponse(r => r.url().includes('/frames?t_ms=') && r.ok(), { timeout: 8000 });
  const id = await page.evaluate(async () => {
    const recorder = await import('/build/capture/recorder.mjs');
    const mic = await import('/build/audio/shared/capture.mjs');
    const track = mic.getActiveStream().getAudioTracks()[0];
    if (window.captionTrack.readyState !== 'ended' || track.readyState !== 'live'
        || recorder.getEngineHealth().recorder_state !== 'recording') throw Error('Recorder lost its mic');
    return recorder.getCaptureState().captureId;
  });
  assert.ok(frames.length >= 2);
  for (const [url, magic] of frames) {
    assert.ok(url.includes('/captures/' + id + '/frames?t_ms='));
    assert.equal(magic, 'ffd8');
  }
  // The meeting's one camera control: off hides the self-view, the recording goes on.
  await page.waitForSelector('#meeting-live .meeting-camera-off:visible');
  assert.equal(await page.locator('#self-view .self-view-off').count(), 0);
  await page.click('#meeting-live .meeting-camera-off');
  await page.waitForSelector('#self-view', { state: 'hidden' });
  assert.equal(await page.evaluate(async () => (await import('/build/capture/recorder.mjs')).getEngineHealth().recorder_state), 'recording');
  await page.click('#capture-pill-stop');
  await page.waitForSelector('#self-view', { state: 'hidden' });
  await page.waitForSelector('#meeting-live', { state: 'hidden' });
}
