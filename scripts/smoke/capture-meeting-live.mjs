import assert from 'node:assert/strict';
import { installMockBackend } from './mock-backend.mjs';
import { waitForReady } from './lib.mjs';

export const NAME = 'capture-meeting-live';
export const DESCRIPTION = 'Video meeting uses one capture, renders captions and keeps recording through WebRTC and frame upload failures';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.addChat('meeting-live-seed', { title: 'Seed', messages: [], lastActiveAt: Date.now() });
}

export default async function run({ page, mock }) {
  await waitForReady(page);
  await page.click('#btn-new-chat-header');
  await page.waitForSelector('#empty-chat-record');
  const mode = value => page.locator(`[data-meeting-mode="${value}"]`);
  assert.equal(await mode('audio').isVisible(), false);
  await page.click('#meeting-options');
  await mode('audio').click();
  assert.equal(await mode('audio').getAttribute('aria-checked'), 'true');
  await mode('video').click();
  assert.equal(await mode('video').getAttribute('aria-checked'), 'true');
  assert.equal(await page.evaluate(() => localStorage.getItem('parley.meetingMode')), 'video');

  // Keep the browser's real MediaRecorder, fake camera device and JPEG encoder.
  await page.evaluate(async () => {
    const caps = await import('/build/speechCapabilities.mjs');
    caps.set({ stt: { provider: 'mock', capabilities: ['live'] }, live: { configured: true }, read_aloud: {} });
    window.addEventListener('parley:meeting-status', ev => { window.meetingStatus = ev.detail; });
    window.RTCPeerConnection = class {
      addTransceiver(track) { window.captionTrack = track; }
      createDataChannel() { return window.captionChannel = {
        readyState: 'open', bufferedAmount: 0, pieces: [],
        send(data) {
          const msg = JSON.parse(data);
          if (msg.type === 'live-frame') this.pieces.push(msg);
          else window.meetingControl = msg;
        },
      }; }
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
  assert.equal(await page.textContent('#meeting-start-label'), 'Record a video meeting');
  assert.ok(await page.isVisible('#meeting-video-icon'));
  const join = page.locator('#meeting-join');
  assert.equal(await join.isChecked(), false);
  await join.click();
  await page.keyboard.press('Escape');
  assert.equal(await join.isVisible(), false);
  assert.equal(await page.evaluate(() => localStorage.getItem('parley.meetingJoin')), '1');
  await page.click('#empty-chat-record');
  await page.waitForSelector('#self-view:visible');
  await page.waitForSelector('#capture-pill .meeting-status:text-is("Live transcript")');
  assert.equal(offer.mode, 'live');
  assert.ok(offer.meeting && offer.chat_id);
  assert.equal(offer.liveCallSave, 'off');
  assert.equal(offer.meeting_pass, true);
  assert.equal(await page.locator('#capture-pill #meeting-controls button').count(), 3);
  assert.equal(await page.locator('#meeting-live').count(), 0);
  const waitFrame = () => page.waitForFunction(() =>
    window.captionChannel.pieces.some(m => m.part + 1 === m.parts));
  await waitFrame();
  const pieces = await page.evaluate(() => window.captionChannel.pieces);
  const jpeg = Buffer.from(pieces.filter(m => m.id === pieces[0].id).map(m => m.data).join(''), 'base64');
  assert.equal(jpeg.subarray(0, 2).toString('hex'), 'ffd8');
  await page.evaluate(() => { window.captionChannel.bufferedAmount = 256 * 1024 + 1; });
  await page.waitForResponse(r => r.url().includes('/frames?t_ms=') && r.ok());
  assert.equal(await page.evaluate(() => window.captionChannel.pieces.length), pieces.length);
  await page.click('#meeting-camera');
  assert.equal(await page.evaluate(() => window.meetingControl.type), 'live-camera-off');
  const desktop = page.viewportSize();
  await page.locator('#capture-pill').evaluate(pill => { pill.style.width = '366px'; });
  assert.ok(await page.evaluate(() => {
    const pill = document.querySelector('#capture-pill');
    return pill.scrollWidth <= pill.clientWidth && !document.querySelector('#meeting-camera').offsetWidth;
  }));
  await page.click('#capture-pill-timer');
  await page.waitForSelector('.capture-sheet-row:text-matches("^Mute ")');
  await page.click('.capture-sheet-row:text-is("Turn camera on")');
  await page.waitForSelector('#self-view:visible');
  await page.locator('#capture-pill').evaluate(pill => { pill.style.width = ''; });
  const view = await page.locator('#self-view').boundingBox();
  await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
  await page.mouse.down();
  await page.mouse.move(10, desktop.height - 10, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => {
    const tile = document.querySelector('#self-view').getBoundingClientRect();
    return Math.round(tile.left) === 12 && tile.bottom < document.querySelector('#capture-pill').getBoundingClientRect().top;
  });
  const captureId = offer.capture_id;
  assert.ok(captureId && offer.capture_offset_ms >= 0);
  const doc = { source: 'capture', capture_id: captureId, path: '/captures/' + captureId + '/transcript.md', format: 'markdown' };
  const reader = page.locator('#doc-drawer-body .doc-drawer-content');
  const event = ev => page.evaluate(ev => window.captionChannel.onmessage({ data: JSON.stringify(ev) }), ev);
  await event({ type: 'live-transcript', role: 'user', text: 'Hello', is_final: true });
  await event({ type: 'live-reply-held' });
  await page.waitForSelector('#meeting-voice.held');
  await event({ type: 'live-transcript', role: 'assistant', item_id: 'a', text: 'Let me check that for you.', is_final: true });
  await page.waitForSelector('#meeting-voice.speaking');
  // Independent storage, no recorder or RTC. Fan the mocked server's
  // doc_show out to both SSE connections, including a settled correction.
  const context = await page.context().browser().newContext();
  try {
    const watcher = await context.newPage();
    const remote = await installMockBackend(watcher);
    remote.addChat(offer.chat_id, { title: 'Meeting', messages: [], lastActiveAt: Date.now() });
    remote.addCapture(offer.chat_id, { id: captureId, status: 'recording', endedAt: null });
    await waitForReady(watcher);
    for (const words of ['Hello room', 'Corrected greeting']) {
      const update = { ...doc, type: 'doc_show', chat_id: offer.chat_id, title: 'Meeting (live)',
        live: true, content: '**Speaker 1** [0:01]: ' + words, displayed_at: Date.now() };
      for (const client of [mock, remote]) client.pushEnvelope({ ...update });
      for (const client of [page, watcher]) {
        await client.locator('#doc-drawer-body .doc-drawer-content').filter({ hasText: words }).waitFor({ state: 'attached', timeout: 6000 });
      }
    }
  } finally { await context.close(); }
  await page.click('#meeting-voice');
  assert.deepEqual(await page.evaluate(() => window.meetingControl), { type: 'meeting-mute', muted: true });
  await page.click('#meeting-voice');
  assert.deepEqual(await page.evaluate(() => window.meetingControl), { type: 'meeting-mute', muted: false });
  const chat_id = offer.chat_id;
  const push = (type, data) => mock.pushEnvelope({ type, chat_id, ...data });
  const turn = { turn_id: 'turn_room', user_message_id: 'umsg_room' };
  push('user_message', { message_id: turn.user_message_id, origin: 'live_ask', text: 'Check calendar' });
  push('turn_start', turn);
  push('reply_final', { message_id: 'msg_room', text: 'Free tomorrow.\nPRIVATE: Clinic' });
  push('turn_end', { ...turn, outcome: 'success', active_turns: 0 });
  await page.waitForSelector('#transcript .agent .private-note:text("Clinic")');
  await page.click('#meeting-invite');
  await page.waitForSelector('#capture-pill .meeting-status:text-is("Live transcript")');
  assert.equal(offer.mode, 'stream');
  assert.equal(offer.captions_only, true);
  assert.ok(!offer.chat_id);
  // Invite mid-meeting. A failed duplex peer should fall back to captions.
  await page.click('#meeting-invite');
  await page.waitForSelector('#capture-pill .meeting-status:text-is("Live transcript")');
  assert.equal(offer.mode, 'live');
  await waitFrame();
  await event({ type: 'live-state', state: 'ended', detail: 'Meeting speak control unavailable' });
  await page.waitForSelector('#capture-pill .meeting-status:text-is("Live transcript")');
  assert.equal(offer.mode, 'stream');
  assert.equal(await page.isVisible('#meeting-voice'), false);
  const say = (text, is_final) => page.evaluate(ev => {
    window.captionChannel.onmessage({ data: JSON.stringify(ev) });
  }, { type: 'transcript', role: 'user', text, is_final });
  await say('Before', false);
  await say('After correction', true);
  assert.match(await reader.textContent(), /Corrected greeting/);
  assert.deepEqual(await page.evaluate(() => window.meetingStatus), { captureId, text: 'Live transcript' });
  push('doc_show', { ...doc, title: 'Rolling (live)', content: '**[+0:00]** Recorder fallback', displayed_at: Date.now() });
  await page.evaluate(() => window.captionChannel.onclose());
  await page.waitForSelector('#capture-pill .meeting-status:text-is("Live transcript unavailable")');
  await page.waitForResponse(r => r.url().includes('/frames?t_ms=') && r.ok(), { timeout: 8000 });
  assert.equal(await page.evaluate(() => window.captionChannel.pieces.length), 0);
  const id = await page.evaluate(async () => {
    const recorder = await import('/build/capture/recorder.mjs');
    const mic = await import('/build/audio/shared/capture.mjs');
    const track = mic.getActiveStream().getAudioTracks()[0];
    if (window.captionTrack.readyState !== 'ended' || track.readyState !== 'live'
        || recorder.getEngineHealth().recorder_state !== 'recording') throw Error('Recorder lost its mic');
    return recorder.getCaptureState().captureId;
  });
  assert.ok(frames.length >= 2);
  await page.waitForSelector('.doc-drawer-content:has-text("Recorder fallback")', { state: 'attached', timeout: 5000 });
  for (const [url, magic] of frames) {
    assert.ok(url.includes('/captures/' + id + '/frames?t_ms='));
    assert.equal(magic, 'ffd8');
  }
  // The meeting's one camera control: off hides the self-view, the recording goes on.
  await page.waitForSelector('#capture-pill #meeting-camera:visible');
  assert.equal(await page.locator('#self-view .self-view-off').count(), 0);
  await page.click('#capture-pill #meeting-camera');
  await page.waitForSelector('#self-view', { state: 'hidden' });
  assert.equal(await page.evaluate(async () => (await import('/build/capture/recorder.mjs')).getEngineHealth().recorder_state), 'recording');
  await page.click('#capture-pill-stop');
  push('doc_show', { ...doc, title: 'Finished', content: '**Speaker 1:** Finished transcript', displayed_at: Date.now() });
  await page.waitForSelector('.doc-drawer-content:has-text("Finished transcript")', { state: 'attached', timeout: 5000 });
  await page.waitForSelector('#self-view', { state: 'hidden' });
  await page.waitForSelector('#meeting-controls', { state: 'hidden' });
}
