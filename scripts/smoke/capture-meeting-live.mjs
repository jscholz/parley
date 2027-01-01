import assert from 'node:assert/strict';
import { installMockBackend } from './mock-backend.mjs';
import { pollUntil, waitForReady } from './lib.mjs';

export const NAME = 'capture-meeting-live';
export const DESCRIPTION = 'Video meeting uses one capture, renders shared transcript updates and keeps recording through WebRTC and frame upload failures';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.seedUserSetting('agentName', '');
  mock.addChat('meeting-live-seed', { title: 'Seed', messages: [], lastActiveAt: Date.now() });
}

export default async function run({ page, mock }) {
  await waitForReady(page);
  await page.click('#btn-new-chat-header');
  await page.waitForSelector('#empty-chat-record');
  await page.click('#meeting-options');
  await page.click('#meeting-video[aria-checked=false]');
  await page.waitForSelector('#meeting-video[aria-checked=true]');
  await page.waitForFunction(() => localStorage.getItem('parley.meetingMode') === 'video');

  await installMeetingPeer(page);
  let offer;
  const modes = [];
  await page.route('**/api/rtc/offer', route => {
    offer = route.request().postDataJSON();
    modes.push(offer.mode);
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
  await page.click('#meeting-agent > button');
  await page.waitForSelector('#meeting-agent [data-value=none][aria-checked=true]:focus');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#meeting-agent > button:focus');
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');
  await page.waitForSelector('#meeting-agent .menu-value:text-is("When addressed")');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#meeting-menu', { state: 'hidden' });
  await page.waitForFunction(() => localStorage.getItem('parley.meetingJoin') === '1');
  const connected = page.waitForResponse(r => r.url().endsWith('/api/rtc/offer') && r.ok());
  await page.click('#empty-chat-record');
  await page.waitForSelector('#agent-presence[data-content=camera]:visible');
  await page.waitForSelector('#capture-pill .meeting-status:text-is("Live transcript")');
  await connected;
  await page.dispatchEvent('#btn-call', 'keydown', { key: 'Enter' });
  await pollUntil(page, async () => {
    const recorder = await import('/build/capture/recorder.mjs');
    return recorder.getCaptureState().active &&
      document.querySelector('.toast.visible .toast-text')?.textContent.includes('Stop the meeting recording');
  }, null, { label: 'meeting keeps the microphone when a call is requested' });
  const aec = await page.evaluate(async () => {
    const mic = await import('/build/audio/shared/capture.mjs');
    const raw = mic.getActiveStream().getAudioTracks()[0].getSettings();
    const voice = window.captionTrack.getSettings();
    // One capture for recorder and agent, through the browser's canceller (the agent will speak into the room).
    // Noise suppression stays off and both use the same device.
    if (!raw.echoCancellation || raw.noiseSuppression || raw.groupId !== voice.groupId) throw Error('Recorder is not on the shared echo-cancelled capture');
    return voice.echoCancellation;
  });
  assert.ok(aec === true || aec === 'remote-only' || aec === 'all', 'the agent hears the cancelled mic');
  assert.equal(offer.echoCancelled, true);
  assert.equal(offer.mode, 'live');
  assert.ok(offer.meeting && offer.chat_id);
  assert.ok(Number.isInteger(offer.recorder_ms) && offer.recorder_ms >= 0);
  assert.equal(offer.agentLabel, '');
  assert.equal(offer.meeting, 'Agent');
  assert.equal(offer.meetingAgentSpeak, 'addressed');
  await page.click('#capture-pill-timer');
  for (const text of ['Agent connecting…', 'Live transcript']) {
    await page.evaluate(async text => {
      const { captureId } = (await import('/build/capture/recorder.mjs')).getCaptureState();
      window.dispatchEvent(new CustomEvent('parley:meeting-status', { detail: { captureId, text } }));
    }, text);
    await page.waitForSelector('.capture-sheet-sub:text-is("' + text + '")');
  }
  const trigger = '.capture-sheet [aria-expanded]';
  await page.focus(trigger);
  await page.keyboard.press('ArrowRight');
  await page.waitForSelector('.capture-sheet [data-value=addressed][tabindex="0"]:focus');
  await page.keyboard.press('ArrowDown');
  await page.waitForSelector('.capture-sheet [data-value=free][tabindex="0"]:focus');
  assert.equal(await page.locator('.capture-sheet [role=radio][tabindex="0"]').count(), 1);
  await page.keyboard.press('Shift+Tab');
  await page.waitForSelector(trigger + ':focus');
  await page.keyboard.press('Tab');
  await page.waitForSelector('.capture-sheet [data-value=free]:focus');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.capture-sheet [aria-expanded=false]:focus');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.capture-sheet', { state: 'hidden' });
  await page.click('#capture-pill-timer');
  await page.click('.capture-sheet [aria-expanded=false]');
  await page.click('.capture-sheet [data-value=free]');
  await page.waitForSelector('.capture-sheet [role=switch]:has-text("Camera")');
  // Pocket lock was removed (2026-12-25): no row for it in the sheet.
  assert.equal(await page.locator('.capture-sheet :text("Pocket lock")').count(), 0);
  await page.waitForFunction(() => window.meetingControl.meetingAgentSpeak === 'free');
  await page.click('.capture-sheet-close');
  assert.deepEqual(offer.agentAliases, []);
  assert.equal(offer.agentAbout, '');
  await page.evaluate(async () => {
    const settings = await import('/build/settings.mjs');
    settings.set('agentName', 'Atlas');
    settings.set('agentAliases', ['Al']);
    settings.set('agentAbout', 'read calendars');
  });
  assert.deepEqual(await page.evaluate(() => window.meetingControl), {
    type: 'agent-profile', agentLabel: 'Atlas', meetingAgentSpeak: 'free', agentAliases: ['Al'], agentAbout: 'read calendars',
  });
  assert.equal(offer.liveCallSave, 'off');
  assert.equal(offer.meeting_pass, undefined);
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
  await pollUntil(page, () => {
    const pill = document.querySelector('#capture-pill');
    return document.querySelector('#transcript').getBoundingClientRect().bottom <= pill.getBoundingClientRect().top + 1
      && pill.scrollWidth <= pill.clientWidth && !document.querySelector('#meeting-camera').offsetWidth
      && document.querySelector('#meeting-voice').offsetWidth > 0;
  });
  await page.click('#capture-pill-timer');
  await page.waitForSelector('.capture-sheet .menu-label:text-is("Mute Atlas")');
  await page.click('.capture-sheet [aria-expanded=false]');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.capture-sheet [aria-expanded=false]:focus');
  await page.click('.capture-sheet .menu-row:has-text("Camera")');
  await page.click('.capture-sheet-close');
  await page.waitForSelector('#agent-presence[data-content=camera]:visible');
  await page.locator('#capture-pill').evaluate(pill => { pill.style.width = ''; });
  const view = await page.locator('#agent-presence').boundingBox();
  await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
  await page.mouse.down();
  await page.mouse.move(10, desktop.height - 10, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => {
    const tile = document.querySelector('#agent-presence').getBoundingClientRect();
    return Math.round(tile.left) === Math.round(document.querySelector('#transcript').getBoundingClientRect().left) + 12 && tile.bottom < document.querySelector('#capture-pill').getBoundingClientRect().top;
  });
  const captureId = offer.capture_id;
  assert.ok(captureId);
  const doc = { source: 'capture', capture_id: captureId, path: '/captures/' + captureId + '/transcript.md', format: 'markdown' };
  const reader = page.locator('#doc-drawer-body .doc-drawer-content');
  const event = ev => page.evaluate(ev => window.captionChannel.onmessage({ data: JSON.stringify(ev) }), ev);
  // A meeting never sounds the call's ready tone (the room would hear it), and
  // never asks the bridge to render call cues into its audio.
  assert.equal(offer.callCues, undefined);
  await page.evaluate(() => { window.__TEST_FEEDBACK_LOG__ = []; });
  await event({ type: 'live-state', state: 'ready' });
  await event({ type: 'listening' });
  await event({ type: 'live-transcript', role: 'user', text: 'Hello', is_final: true });
  await event({ type: 'live-reply-held' });
  await page.waitForSelector('#meeting-voice.held');
  await event({ type: 'live-transcript', role: 'assistant', item_id: 'a', text: 'Let me check that for you.', is_final: true });
  await page.waitForSelector('#meeting-voice.speaking');
  // Later events have been handled, so a ready tone would be on the record by now.
  assert.deepEqual(await page.evaluate(() => window.__TEST_FEEDBACK_LOG__.map(e => e.type).filter(t => t.startsWith('call-cue:'))), []);
  assert.equal(await page.evaluate(() => window.captionTrack.enabled), true);
  assert.equal(offer.echoCancelled, true);
  assert.ok(await page.evaluate(async () => {
    const mic = await import('/build/audio/shared/capture.mjs');
    return mic.getActiveStream().getAudioTracks()[0].enabled;
  }));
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
        live: true, content: '**Speaker 1** [0:01]: ' + words + '\n\n**Speaker 1** [0:03]: Again\n\n**[+0:06]** Pending', displayed_at: Date.now() };
      for (const client of [mock, remote]) client.pushEnvelope({ ...update });
      for (const client of [page, watcher]) {
        await client.locator('#doc-drawer-body .doc-drawer-content').filter({ hasText: words }).waitFor({ state: 'attached', timeout: 6000 });
      }
    }
    assert.equal(await reader.locator('.meeting-speaker').count(), 2);
    assert.equal(await reader.locator('button.doc-speaker').count(), 1);
    assert.equal(await reader.locator('.meeting-time').first().getAttribute('data-seek'), '0:01');
    assert.equal(await reader.locator('p[data-seek="0:03"]').textContent(), 'Again');
  } finally { await context.close(); }
  assert.equal(await page.getAttribute('#meeting-voice', 'aria-label'), 'Mute agent');
  await page.click('#meeting-voice');
  assert.deepEqual(await page.evaluate(() => window.meetingControl), { type: 'meeting-mute', muted: true });
  assert.equal(await page.getAttribute('#meeting-voice', 'aria-label'), 'Unmute agent');
  await page.click('#meeting-voice');
  assert.deepEqual(await page.evaluate(() => window.meetingControl), { type: 'meeting-mute', muted: false });
  const chat_id = offer.chat_id;
  const push = (type, data) => mock.pushEnvelope({ type, chat_id, ...data });
  const turn = { turn_id: 'turn_room', user_message_id: 'umsg_room' };
  const live_ask = { version: 1, live_call: 'captions', generation: 1, call_id: 'job',
    kind: 'delegate', request: 'Check calendar', meeting: true, user_message_id: turn.user_message_id, context: ['Voice: What about tomorrow?'] };
  push('user_message', { message_id: turn.user_message_id, origin: 'live_ask', text: 'Check calendar', live_ask });
  push('turn_start', turn);
  push('reply_final', { message_id: 'msg_room', text: 'Free tomorrow. PRIVATE: Clinic', live_ask });
  push('turn_end', { ...turn, outcome: 'success', active_turns: 0 });
  await page.waitForSelector('#transcript .live-ask .activity-row-summary:has-text("Asked the agent: Check calendar")');
  assert.equal(await page.locator('#transcript .live-ask').count(), 1);
  await page.click('#transcript .live-ask .activity-row-summary');
  await page.waitForSelector('#transcript .live-ask .private-note:text("Clinic")');
  assert.equal(await page.locator('#transcript .agent .private-note').count(), 0);
  assert.equal(await page.getAttribute('#meeting-invite', 'aria-label'), 'Remove agent');
  await page.click('#meeting-invite');
  await page.waitForSelector('#capture-pill .meeting-status:text-is("Live transcript")');
  assert.equal(offer.mode, 'live');
  const rejoined = page.waitForResponse(r => r.url().endsWith('/api/rtc/offer') && r.ok());
  assert.equal(await page.getAttribute('#meeting-invite', 'aria-label'), 'Include agent');
  await page.click('#meeting-invite');
  await rejoined;
  await page.waitForSelector('#capture-pill .meeting-status:text-is("Live transcript")');
  assert.equal(offer.mode, 'live');
  await waitFrame();
  // A recorder interruption replaces the microphone peer but keeps the camera track.
  const videoId = await pollUntil(page, () =>
    document.querySelector('#agent-presence video')?.srcObject?.getVideoTracks()[0]?.id);
  await page.evaluate(async () => {
    const state = (await import('/build/capture/recorder.mjs')).getCaptureState();
    for (const phase of ['interrupted', 'recording']) {
      window.dispatchEvent(new CustomEvent('parley:capture-state', { detail: { ...state, phase } }));
    }
  });
  await pollUntil(page, id => {
    const track = document.querySelector('#agent-presence video')?.srcObject?.getVideoTracks()[0];
    return track?.id === id && track.readyState === 'live' && window.captionChannel.pieces.length > 0;
  }, videoId, { label: 'same camera survives recorder interruption and feeds the resumed peer' });
  await page.evaluate(async () => (await import('/build/status.mjs')).setState('reconnecting'));
  await event({ type: 'live-state', state: 'reconnecting' });
  await page.waitForSelector('.meeting-status:text("Agent reconnecting")');
  await event({ type: 'live-state', state: 'ended', detail: 'Meeting speak control unavailable' });
  await page.waitForSelector('#capture-pill .meeting-status:text("Agent unavailable")');
  assert.equal(await page.isVisible('#meeting-voice'), false);
  assert.equal(await page.locator('#status.shown').count(), 0);
  await page.evaluate(async () => (await import('/build/status.mjs')).setState('connected'));
  assert.deepEqual(modes, ['live', 'live', 'live']);
  assert.match(await reader.textContent(), /Corrected greeting/);
  assert.deepEqual(await page.evaluate(() => window.meetingStatus), { captureId, text: 'Agent unavailable (Meeting speak control unavailable)' });
  push('doc_show', { ...doc, title: 'Rolling (live)', content: '**[+0:00]** Recorder update', displayed_at: Date.now() });
  await page.waitForResponse(r => r.url().includes('/frames?t_ms=') && r.ok(), { timeout: 8000 });
  await page.waitForSelector('#agent-presence', { state: 'hidden' });
  const id = await page.evaluate(async () => {
    const recorder = await import('/build/capture/recorder.mjs');
    const mic = await import('/build/audio/shared/capture.mjs');
    const track = mic.getActiveStream().getAudioTracks()[0];
    if (window.captionTrack.readyState !== 'ended' || track.readyState !== 'live'
        || recorder.getEngineHealth().recorder_state !== 'recording') throw Error('Recorder lost its mic');
    return recorder.getCaptureState().captureId;
  });
  assert.ok(frames.length >= 2);
  await page.waitForSelector('.doc-drawer-content:has-text("Recorder update")', { state: 'attached', timeout: 5000 });
  for (const [url, magic] of frames) {
    assert.ok(url.includes('/captures/' + id + '/frames?t_ms='));
    assert.equal(magic, 'ffd8');
  }
  // The meeting's one camera control: off hides the self-view, the recording goes on.
  await page.waitForSelector('#capture-pill #meeting-camera:visible');
  assert.equal(await page.locator('#agent-presence .self-view-off').count(), 0);
  await page.click('#capture-pill #meeting-camera');
  await page.waitForSelector('#agent-presence', { state: 'hidden' });
  assert.equal(await page.evaluate(async () => (await import('/build/capture/recorder.mjs')).getEngineHealth().recorder_state), 'recording');
  await page.click('#capture-pill-stop');
  push('doc_show', { ...doc, title: 'Finished', content: '**Speaker 1:** Finished transcript', displayed_at: Date.now() });
  await page.waitForSelector('.doc-drawer-content:has-text("Finished transcript")', { state: 'attached', timeout: 5000 });
  await page.waitForSelector('#agent-presence', { state: 'hidden' });
  await page.waitForSelector('#meeting-controls', { state: 'hidden' });
}

export async function installMeetingPeer(page) {
  // Keep the browser's real MediaRecorder, fake camera device and JPEG encoder.
  await page.evaluate(async () => {
    const caps = await import('/build/speechCapabilities.mjs');
    caps.set({ stt: { provider: 'mock', capabilities: ['live'] }, live: { configured: true }, read_aloud: {} });
    window.addEventListener('parley:meeting-status', ev => { window.meetingStatus = ev.detail; });
    window.RTCPeerConnection = class extends EventTarget {
      addTransceiver(track) { window.captionTrack = track; }
      createDataChannel() { return window.captionChannel = Object.assign(new EventTarget(), {
        readyState: 'open', bufferedAmount: 0, pieces: [],
        send(data) {
          const msg = JSON.parse(data);
          if (msg.type === 'live-frame') this.pieces.push(msg);
          else window.meetingControl = msg;
        },
      }); }
      async createOffer() { return { type: 'offer', sdp: 'mock' }; }
      async setLocalDescription(desc) { this.localDescription = desc; }
      async setRemoteDescription() { window.captionChannel.onopen(); }
      close() {}
    };
  });
}
