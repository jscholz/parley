import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { installMeetingPeer } from './capture-meeting-live.mjs';
import { waitForReady } from './lib.mjs';
export { MOCK_SETUP } from './capture-meeting-live.mjs';

export const NAME = 'capture-meeting-echo';
export const DESCRIPTION = 'Meeting echo source, live invitation seam and raw fallback';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const AUDIO_FIXTURE = 'capture-tone.wav';

export default async function run({ page, log }) {
  await waitForReady(page);
  await installMeetingPeer(page);
  await page.route('**/api/rtc/offer', route =>
    route.fulfill({ json: { type: 'answer', sdp: 'mock', peer_id: 'echo' } }));
  await page.route('**/api/rtc/close', route => route.fulfill({ json: {} }));
  const journal = [];
  await page.route('**/captures/*/journal', route => {
    journal.push(...route.request().postDataJSON().lines);
    return route.fulfill({ json: {} });
  });
  const segments = [];
  page.on('request', req => {
    const match = req.url().match(/\/captures\/[^/]+\/segments\/(\d+)$/);
    if (match) segments[Number(match[1])] = {
      t: Number(req.headers()['x-parley-t0-ms']), data: req.postDataBuffer(),
    };
  });
  await page.evaluate(async () => {
    window.mic = await import('/build/audio/shared/capture.mjs');
    window.prefs = await import('/build/settings.mjs');
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async opts => {
      if (!opts.audio) return gum(opts);
      if (window.refusal && opts.audio.echoCancellation && opts.audio.autoGainControl) {
        if (window.refusal === 'reject') throw new DOMException('AEC unavailable', 'NotReadableError');
        opts.audio.echoCancellation = false;
        delete opts.audio.advanced;
      }
      const stream = await gum(opts);
      window.inputs.push(stream.getAudioTracks()[0]);
      return stream;
    };
  });
  assert.equal(await page.evaluate(() => prefs.get().meetingAgentEcho), 'browser');   // the default: cancel on the device
  for (const scenario of ['server', 'browser', 'ignore', 'mid', 'reject']) {
    const mid = scenario === 'mid' || scenario === 'reject';
    const shared = scenario === 'mid' || scenario === 'browser';
    await page.click('#btn-new-chat-header');
    await page.waitForSelector('#empty-chat-record');
    await page.evaluate(scenario => {
      window.inputs = [];
      window.refusal = ['ignore', 'reject'].includes(scenario) && scenario;
      prefs.set('meetingAgentEcho', scenario === 'server' ? 'server' : 'browser');
    }, scenario);
    await page.click('#meeting-options');
    await page.click('#meeting-agent > button');
    await page.click(mid ? '#meeting-agent [data-value=none]' : '#meeting-agent [data-value=addressed]');
    await page.keyboard.press('Escape');
    segments.length = journal.length = 0;
    const offered = page.waitForRequest('**/api/rtc/offer');
    await page.click('#empty-chat-record');
    if (mid) {
      await page.waitForSelector('#meeting-invite:visible');
      assert.equal(await page.evaluate(() => inputs[0].getSettings().echoCancellation), false);
      await page.waitForTimeout(1500);
      await page.click('#meeting-invite');
    }
    const offer = (await offered).postDataJSON();
    const state = await page.evaluate(() => {
      const recorder = mic.getActiveStream().getAudioTracks()[0];
      const live = inputs.filter(t => t.readyState === 'live');
      return { live: live.length, echo: recorder.getSettings().echoCancellation,
        voice: captionTrack.getSettings().echoCancellation, separate: live.includes(captionTrack),
        distinct: recorder !== captionTrack, count: inputs.length };
    });
    log(scenario + ' ' + JSON.stringify(state));
    assert.equal(state.live, shared ? 1 : 2);
    assert.equal(state.distinct, true);
    assert.equal(state.separate, !shared);
    assert.equal(!!state.echo, shared);
    assert.equal(offer.echoCancelled, shared || state.voice === true);
    if (scenario === 'server') assert.equal(state.count, 2);
    if (scenario === 'browser') assert.equal(state.count, 1);
    if (shared) {
      assert.equal(state.voice, state.echo);
      assert.equal(await page.evaluate(() => {
        const track = mic.getActiveStream().getAudioTracks()[0];
        return !track.getCapabilities().echoCancellation.includes('remote-only')
          || track.getSettings().echoCancellation === 'remote-only';
      }), true);
    }
    if (mid) {
      await page.waitForRequest('**/segments/1', { timeout: 12000 });
      assert.match(journal.join('\n'), /INTERRUPTED enabling agent echo/);
      assert.match(journal.join('\n'), new RegExp('RESUMED agent echo=' + (shared ? 'browser' : 'server')));
      const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-ac', '1',
        '-ar', '48000', '-f', 's16le', '-'], { input: segments[0].data });
      const gap = segments[1].t - segments[0].t - pcm.length / 96;
      log(scenario + ' decoded gap ms ' + gap + ' ' + journal.join(' '));
      assert(segments[1].data.length > 0 && pcm.length > 0);
    }
    await page.click('#meeting-invite');
    assert.equal(await page.evaluate(() => mic.getActiveStream().active && captionTrack.readyState === 'ended'), true);
    await page.evaluate(async () => (await import('/build/capture/recorder.mjs')).stopMeetingCapture());
  }
}
