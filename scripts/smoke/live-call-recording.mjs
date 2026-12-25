// Live voice calls can be recorded for troubleshooting (docs/LIVE_VOICE.md §9–§10) — the web
// client's half:
//
//   R1  a call's lines from history render as ordinary bubbles (since
//       2026-12-21; no "· live call" label), in time order between the turns; the
//       call's card says "Live call · 1:35 · with video"
//   R2  a `live_rows` envelope adds the new line in place, no refetch
//   R3  opening the call card shows the CALL PLAYER (a sheet over the
//       chat, not the documents drawer): its lines, a frame scrubber the
//       frame image follows (frames/<t_ms>.jpg), the audio strip; nothing
//       lands on the docs shelf (a call is not a document, box round 1)
//   R4  in a LIVE call: the panel shows "Starting recording…" then
//       "Recording" on the bridge's live-recording envelope
//   R5  the camera (Chromium's fake device): off by default; on → a
//       self-view and one JPEG a second over the data channel, in
//       `live-frame` pieces that reassemble to a JPEG within the size
//       limits; the choice is remembered; hang-up hides the panel and
//       stops the camera. The next call starts it again.
// The peer is the shared fake (lib-callround.mjs): no audio bridge, no
// model server. The bridge's side is audio-bridge/tests/test_live_recording.py.

import { waitForReady, resetServerSettings, pollUntil, assert, openSidebar, clickRow } from './lib.mjs';
import { installFakePeer, dcRecv, openConnectedCall, hangUp } from './lib-callround.mjs';

export const NAME = 'live-call-recording';
export const DESCRIPTION = 'Live call lines render as live rows + a call card with duration/video; live_rows adds in place; the card opens the call player (lines, audio, frame scrubber), never a document; in a live call the Recording mark, and camera (fake device) work, frames go over the data channel';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:live-call-rec';
const CAP = 'cap_1797000000000_c0ffee';
const T0 = Date.now() / 1000 - 1200;
const FRAMES = [1000, 2000, 3000, 4000, 5000];

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, {
    title: 'Call with the voice', lastActiveAt: Date.now() - 1000,
    messages: [
      { role: 'user', content: 'Before the call', parley_id: 'umsg_lc_1', timestamp: T0 },
      { role: 'notification', kind: 'artifact', parley_id: 'art_00000000000000c1', timestamp: T0 + 5,
        content: '🎙️ **Live call**',
        artifact: { doc_id: 'cafe00c1', title: 'Live call 2026-12-20 13:05', format: 'markdown',
          source: 'capture', capture_id: CAP, live: false, capture_kind: 'live-call', duration_ms: 95_000, video: true } },
      { role: 'user', kind: 'live', origin: 'live', content: 'What am I holding?', parley_id: 'live_lc_u1', timestamp: T0 + 10 },
      { role: 'assistant', kind: 'live', origin: 'live', content: 'Let me ask your agent.', parley_id: 'live_lc_a1', timestamp: T0 + 12 },
      // The call asking the agent (origin live_ask): digest + request.
      { role: 'user', origin: 'live_ask', content: '[Live call, the last things said (most recent last)]\nUser: What am I holding?\nVoice: Let me ask your agent.\n\n[Request from the live call]\nLC-ASK-MARK What is the user holding?', parley_id: 'umsg_lc_ask', timestamp: T0 + 13 },
      { role: 'assistant', content: 'LC-REPLY-MARK A red mug.', parley_id: 'msg_lc_1', timestamp: T0 + 20 },
    ],
  });
  mock.addCapture(CHAT, {
    id: CAP, kind: 'live-call', title: 'Live call 2026-12-20 13:05',
    transcript: '# Live call 2026-12-20 13:05\n\n_Live call · Recorded 2026-12-20 13:05 · 1:35 · camera on (5 frames)_\n\n**[+0:01]** **You:** LC-TRANSCRIPT-MARK What am I holding?\n\n**[+0:03]** **Voice:** Let me ask your agent.\n',
    transcript_path: `/c/${CAP}/transcript.md`,
    durationMs: 95_000, frameCount: FRAMES.length,
    lines: [
      { item_id: 'u1', role: 'user', text: 'LC-PLAYER-MARK What am I holding?', t_ms: 1000 },
      { item_id: 'a1', role: 'assistant', text: 'Let me ask your agent.', t_ms: 3000 },
    ],
  });
}

const state = () => {
  const t = document.getElementById('transcript');
  const kids = Array.from(t.children).filter((c) => c.getAttribute('data-key'));
  return {
    order: kids.map((c) => c.getAttribute('data-key')),
    // Since 2026-12-21 a live call's lines are ordinary bubbles (user s0 / agent), no "· live call" label.
    lines: ['live_lc_u1', 'live_lc_a1'].map((k) => t.querySelector(`[data-key="${k}"]`)).filter(Boolean).map((l) => ({
      key: l.getAttribute('data-key'), role: l.classList.contains('s0') ? 'user' : 'assistant',
      bubble: l.classList.contains('line'), label: /· live call/.test(l.textContent || ''),
      text: (l.querySelector('.text')?.textContent || '').trim(),
    })),
    bubbles: t.querySelectorAll('.line.s0, .line.s1').length,
    card: (() => {
      const r = t.querySelector('.artifact-row[data-key="art_00000000000000c1"]');
      return r ? { sub: r.querySelector('.artifact-card-sub')?.textContent, icon: r.querySelector('.artifact-card-icon')?.dataset.icon } : null;
    })(),
  };
};

export default async function run({ page, log, mock }) {
  // Frames for the call card's scrubber (the mock backend has no frames
  // route): five distinct JPEGs, drawn in the page.
  const jpegs = await page.evaluate((n) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      const c = document.createElement('canvas'); c.width = 64; c.height = 48;
      const g = c.getContext('2d'); g.fillStyle = `hsl(${i * 70},70%,50%)`; g.fillRect(0, 0, 64, 48);
      out.push(c.toDataURL('image/jpeg', 0.8).split(',')[1]);
    }
    return out;
  }, FRAMES.length);
  await page.route(`**/api/parley/captures/${CAP}/frames`, (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ capture_id: CAP, frames: FRAMES.map((t) => ({ t_ms: t, bytes: 100 })) }),
  }));
  await page.route(`**/api/parley/captures/${CAP}/frames/*.jpg`, (route) => {
    const t = Number(new URL(route.request().url()).pathname.split('/').pop().replace('.jpg', ''));
    const i = Math.max(0, FRAMES.indexOf(t));
    return route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.from(jpegs[i], 'base64') });
  });
  await page.route('**/api/parley/speech/providers', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ slots: [{ id: 'live', label: 'Live voice', current: { provider: 'realtime', configured: true }, options: [] }] }),
  }));
  mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } });
  await installFakePeer(page);
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: true, callKeepAudio: false, callOffRecord: false });
  await waitForReady(page);
  await page.evaluate(() => { try { localStorage.removeItem('parley.liveCamera'); localStorage.removeItem('parley.liveRecordingNoticeSeen'); } catch {} });

  // ── R1 history ──────────────────────────────────────────────────────
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, () => /LC-REPLY-MARK/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'R1: history did not render' });
  let st = await page.evaluate(state);
  assert(st.lines.length === 2, `R1: two live lines: ${JSON.stringify(st.lines)}`);
  assert(st.lines[0].role === 'user' && st.lines[0].bubble && !st.lines[0].label && /What am I holding\?/.test(st.lines[0].text), `R1 user line: ${JSON.stringify(st.lines[0])}`);
  assert(st.lines[1].role === 'assistant' && st.lines[1].bubble && !st.lines[1].label, `R1 voice line: ${JSON.stringify(st.lines[1])}`);
  const idx = (k) => st.order.indexOf(k);
  assert(idx('umsg_lc_1') < idx('art_00000000000000c1') && idx('art_00000000000000c1') < idx('live_lc_u1')
    && idx('live_lc_u1') < idx('live_lc_a1') && idx('live_lc_a1') < idx('msg_lc_1'), `R1 order: ${st.order}`);
  assert(st.card && st.card.icon === 'call' && st.card.sub === 'Live call · 1:35 · with video', `R1 card: ${JSON.stringify(st.card)}`);
  const ask = await page.evaluate(() => {
    const t = document.getElementById('transcript');
    const row = t.querySelector('.live-ask');
    const userBubbles = [...t.querySelectorAll('.line.s0')].map((b) => b.textContent);
    return {
      line: row?.querySelector('.ar-summary-label')?.textContent || null,
      expanded: !!row?.querySelector('details[open]'),
      context: row?.textContent || null,
      leaked: userBubbles.some((b) => /\[Live call|\[voice\]|LC-ASK-MARK/.test(b)),
    };
  });
  assert(/^Asked the agent: LC-ASK-MARK What is the user holding\?$/.test(ask.line || '') && !ask.expanded
    && /What am I holding\?/.test(ask.context || '') && !ask.leaked, `R1 the hand-over is one collapsed tool-style row, the digest inside it: ${JSON.stringify(ask)}`);
  log('R1 live lines render as call rows in order; the card says Live call · 1:35 · with video; the hand-over is one line');

  // ── R2 live_rows envelope ───────────────────────────────────────────
  // Opening the chat runs a cache resume + a delta fetch; let it settle
  // first (every /messages request answered, none for 800 ms), so a fetch
  // counted below can only be one the envelope caused.
  const fetches = [];
  let open = 0;
  let lastAt = Date.now();
  const isMsgs = (r) => r.url().includes(`/sessions/${encodeURIComponent(CHAT)}/messages`);
  page.on('request', (r) => { if (isMsgs(r)) { fetches.push(r.url()); open += 1; lastAt = Date.now(); } });
  const done = (r) => { if (isMsgs(r)) { open -= 1; lastAt = Date.now(); } };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  { const start = Date.now(); while (!(open <= 0 && Date.now() - lastAt > 800) && Date.now() - start < 10_000) await page.waitForTimeout(50); }
  const before = fetches.length;
  mock.pushEnvelope({ type: 'live_rows', chat_id: CHAT, rows: [
    { parley_id: 'live_lc_u2', item_id: 'item_u2', role: 'user', content: 'LC-NEW-LINE-MARK thanks', created_at: Date.now() / 1000, origin: 'live', kind: 'live' },
  ] });
  {
    const start = Date.now();
    let dbg = null;
    while (Date.now() - start < 6000) {
      dbg = await page.evaluate(async (chat) => {
        const store = await import('/build/transcript/store.mjs');
        return {
          dom: /LC-NEW-LINE-MARK/.test(document.getElementById('transcript').textContent || ''),
          store: (store.peekState(chat)?.durable || []).map((d) => d.parley_id),
        };
      }, CHAT);
      if (dbg.dom) break;
      await page.waitForTimeout(100);
    }
    assert(dbg.dom, `R2: the live_rows line did not appear: ${JSON.stringify(dbg)}`);
  }
  st = await page.evaluate(state);
  const where = await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('#transcript *')).find((e) => e.children.length === 0 && /LC-NEW-LINE-MARK/.test(e.textContent || ''));
    let row = el; while (row && row.parentElement && row.parentElement.id !== 'transcript') row = row.parentElement;
    return row ? row.outerHTML.slice(0, 300) : 'none';
  });
  assert(st.order.indexOf('live_lc_u2') > st.order.indexOf('msg_lc_1'), `R2: the new line sits after the reply: ${st.order} — ${where}`);
  assert(fetches.length === before, `R2: the line must come from the envelope, not a refetch: ${fetches.slice(before)}`);
  log('R2 a live_rows line lands in place without a refetch');

  assert(await page.locator('.call-player, #doc-drawer-body .doc-drawer-header').count() === 0,
    'R3: a call opened a viewer without a tap');
  // ── R3 the card opens transcript + frames ───────────────────────────
  await page.click('#transcript .artifact-row[data-key="art_00000000000000c1"] .artifact-card');
  await pollUntil(page, () => document.querySelectorAll('.call-player .call-player-line').length === 2, null, { timeout: 8000, label: 'R3: the call player did not open with its lines' });
  const pl = await page.evaluate(() => ({
    sub: document.querySelector('.call-player-sub')?.textContent,
    lines: [...document.querySelectorAll('.call-player-line')].map((l) => `${l.querySelector('.call-player-time').textContent}|${l.querySelector('.call-player-who').textContent}|${l.querySelector('.call-player-said').textContent}`),
    strip: !!document.querySelector('.call-player .doc-player-strip'),
    transcriptDoc: /LC-TRANSCRIPT-MARK/.test(document.body.textContent || ''),
    drawerDoc: !!document.querySelector('#doc-drawer-body .doc-drawer-header'),
    shelf: JSON.parse(localStorage.getItem('parley.docs.v2') || '{"docs":[]}').docs?.length ?? 0,
  }));
  assert(pl.sub === 'Live call · 1:35 · with video' && pl.strip, `R3 player head + audio strip: ${JSON.stringify(pl)}`);
  assert(pl.lines[0] === '+0:01|You|LC-PLAYER-MARK What am I holding?' && /\|Agent\|Let me ask your agent\.$/.test(pl.lines[1]), `R3 lines: ${JSON.stringify(pl.lines)}`);
  assert(!pl.transcriptDoc && !pl.drawerDoc && pl.shelf === 0, `R3: no document opened for the call: ${JSON.stringify(pl)}`);
  await pollUntil(page, () => {
    const s = document.querySelector('.call-player .doc-frames');
    return !!s && !s.hidden && !!s.querySelector('img')?.getAttribute('src');
  }, null, { timeout: 6000, label: 'R3: no frame strip' });
  const f0 = await page.evaluate(() => ({ src: document.querySelector('.doc-frames-img').getAttribute('src'), max: document.querySelector('.doc-frames-range').max, clock: document.querySelector('.doc-frames-clock').textContent }));
  assert(/\/frames\/1000\.jpg$/.test(f0.src) && f0.max === '4' && /1\/5/.test(f0.clock), `R3 first frame: ${JSON.stringify(f0)}`);
  await page.evaluate(() => { const r = document.querySelector('.doc-frames-range'); r.value = '3'; r.dispatchEvent(new Event('input', { bubbles: true })); });
  const f3 = await page.evaluate(() => document.querySelector('.doc-frames-img').getAttribute('src'));
  assert(/\/frames\/4000\.jpg$/.test(f3), `R3 scrub to frame 4: ${f3}`);
  await page.click('.call-player-close');
  await pollUntil(page, () => !document.querySelector('.call-player-overlay'), null, { timeout: 3000, label: 'R3: the player did not close' });
  log('R3 the call card opens the call player (lines, audio, frame scrubber), no document');

  await page.evaluate(() => {
    const advanced = document.getElementById('settings-advanced-toggle');
    if (!advanced.checked) advanced.click();
  });
  await page.click('#btn-call-mode');
  await page.click('[data-call-picker] > button');
  await page.click('[data-call-picker] [data-call-style="realtime"]');
  await pollUntil(page, () => document.querySelector('[data-call-camera]:not([hidden])')?.getAttribute('role') === 'switch',
    null, { timeout: 5000, label: 'R4: missing Camera switch' });
  await page.evaluate(() => {
    document.getElementById('btn-call-mode').click();
    const advanced = document.getElementById('settings-advanced-toggle');
    if (!advanced.checked) advanced.click();
    document.getElementById('set-call-keep-audio').click();
  });
  await pollUntil(page, async () => (await import('/build/settings.mjs')).get().callKeepAudio, null, { label: 'Troubleshooting preference enabled' });
  const offer = () => page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/rtc/offer')).then(r => r.postDataJSON().liveCallSave);
  let offers = 0;
  page.on('request', r => {
    if (r.method() === 'POST' && r.url().endsWith('/api/rtc/offer')) offers++;
  });
  const full = offer();

  // ── R4/R5 a live call ───────────────────────────────────────────────
  await page.evaluate(async () => {
    const platform = await import('/build/audio/shared/platform.mjs');
    platform.primeAudio(document.createElement('audio'));
  });
  await openConnectedCall(page, 'live');
  assert(await full === 'full', 'Troubleshooting records audio');
  await page.evaluate(async () => (await import('/build/capture/pill.mjs')).startMeetingHere());
  await pollUntil(page, async () => {
    const recorder = await import('/build/capture/recorder.mjs');
    return !recorder.getCaptureState().active &&
      document.querySelector('.toast.visible .toast-text')?.textContent.includes('Finish using the microphone');
  }, null, { label: 'call keeps the microphone when a meeting is requested' });
  const panel = () => page.evaluate(() => {
    const p = document.getElementById('agent-presence');
    if (!p) return null;
    return {
      hidden: p.hidden, rec: p.querySelector('.live-rec-dot')?.title, state: p.dataset.recording,
      notice: p.querySelector('.live-call-notice')?.hidden === false ? p.querySelector('.live-call-notice').textContent : '',
      cam: p.querySelector('.live-cam-btn')?.getAttribute('aria-pressed'),
      preview: document.getElementById('agent-presence')?.dataset.content === 'camera',
    };
  });
  await pollUntil(page, () => { const p = document.getElementById('agent-presence'); return !!p && !p.hidden; }, null, { timeout: 5000, label: 'R4: no live-call panel' });
  let p = await panel();
  assert(p.rec === 'Starting recording…' && !p.notice && p.cam === 'false' && !p.preview, `R4 before the bridge says: ${JSON.stringify(p)}`);
  await dcRecv(page, { type: 'live-state', state: 'ready' });
  // The composer mic is the call's mute button: outlined, with the voice
  // level kept, never the red record fill (the hang-up is the red one).
  await pollUntil(page, () => parseFloat(document.querySelector('#btn-mic.call-mute:not(.active)')?.style.getPropertyValue('--mic-peak')) > 0);
  await page.click('#btn-mic');
  await pollUntil(page, async () => !(await import('/build/audio/realtime/realtime.mjs')).getMicStream().getAudioTracks()[0].enabled);
  await pollUntil(page, () => {
    const b = document.getElementById('btn-mic');
    return b?.getAttribute('aria-pressed') === 'true' && b.getAttribute('aria-label') === 'Unmute microphone'
      && getComputedStyle(b.querySelector('[data-icon="mic-off"]')).display !== 'none';
  }, null, { label: 'R4: muting does not show on the mic' });
  await page.click('#btn-mic');
  await pollUntil(page, async () => (await import('/build/audio/realtime/realtime.mjs')).getMicStream().getAudioTracks()[0].enabled);
  await pollUntil(page, () => document.getElementById('btn-mic')?.getAttribute('aria-pressed') === 'false', null, { label: 'R4: unmuting does not show on the mic' });
  const speech = (role, text, is_final) => dcRecv(page, {
    type: 'live-transcript', item_id: 'item_' + role, role, text, is_final,
  });
  await speech('user', 'Provisional marker', false);
  await pollUntil(page, () => {
    const row = document.querySelector('#transcript .line.s0.provisional');
    if (!row?.textContent.includes('Provisional marker')) return false;
    window.speechRow = row;
    return getComputedStyle(row.querySelector('.bubble')).outlineStyle === 'dotted';
  });
  await speech('user', 'Provisional marker complete', true);
  await pollUntil(page, () => window.speechRow.isConnected && !window.speechRow.matches('.provisional')
    && window.speechRow.textContent.includes('marker complete'));
  mock.pushEnvelope({ type: 'live_rows', chat_id: CHAT, rows: [
    { parley_id: 'live_dc_saved', item_id: 'item_user', role: 'user', content: 'Provisional marker stored',
      created_at: Date.now() / 1000, origin: 'live', kind: 'live' },
  ] });
  await pollUntil(page, () => window.speechRow.isConnected && window.speechRow.textContent.includes('marker stored'));
  await speech('assistant', 'Paced response with a long unspoken remainder', true);
  await pollUntil(page, () => document.querySelector('.voice-bubble.provisional .text')?.textContent.startsWith('Paced'));
  assert(await page.evaluate(() => {
    const bar = document.querySelector('#live-call-status').textContent;
    return /Agent speaking/.test(bar) && !/Voice:|Paced|Provisional marker/.test(bar)
      && !document.querySelector('.voice-bubble.provisional .text').textContent.includes('remainder');
  }), 'Status only while voice is playing');
  await dcRecv(page, { type: 'live-interrupted' });
  await pollUntil(page, () => !!document.querySelector('.voice-bubble:not(.provisional) .cut-off'));
  // This capture has no document. Only capture_changed delivers its card.
  const capture = { id: 'cap_1797000000001_c0ffee', kind: 'live-call', title: 'Live call', started_at: Date.now() };
  const card = { type: 'capture_changed', kind: 'artifact', chat_id: CHAT, artifact_id: 'art_00000000000000c2' };
  const selector = `#transcript .artifact-row[data-key="${card.artifact_id}"]`;
  await dcRecv(page, { type: 'live-recording', state: 'on', capture_id: capture.id });
  mock.pushEnvelope({ ...card, artifact_cause: 'created', capture: { ...capture, status: 'recording' } });
  await pollUntil(page, sel => document.querySelector(sel + ' .artifact-card-sub')?.textContent === 'Live call · recording…',
    selector, { timeout: 5000, label: 'R4: missing recording card' });
  const recordingRow = await page.waitForSelector(selector);
  await pollUntil(page, () => document.querySelector('#agent-presence .live-rec-dot')?.title === 'Recording', null, { timeout: 4000, label: 'R4: Recording mark' });
  const cards = page.locator('#transcript .artifact-card-icon[data-icon="call"]');
  const cardCount = await cards.count();
  await page.evaluate(async () => {
    const peer = window.__TEST_FAKE_PC__;
    peer._setConnectionState('disconnected');
    await new Promise(resolve => setTimeout(resolve, 500));
    peer._setConnectionState('connected');
  });
  await pollUntil(page, async () => (await import('/build/audio/realtime/controls.mjs')).isOpen(),
    null, { timeout: 2000, label: 'Original call did not recover' });
  assert(offers === 1 && await cards.count() === cardCount && await recordingRow.evaluate(r => r.isConnected),
    'A transient disconnect must keep one offer and the original recording card');
  log('R4 the panel says Recording once the bridge opened the capture');

  await page.evaluate(() => {
    document.getElementById('set-call-keep-audio').click();
    window.__TEST_DC_SENDS__.length = 0;
  });
  assert((await panel()).rec === 'Recording', 'R4: Save must not switch the running call');
  await page.click('#agent-presence.minimized');
  await page.click('#agent-presence .live-cam-btn');
  await pollUntil(page, () => document.querySelector('#agent-presence .live-cam-btn')?.getAttribute('aria-pressed') === 'true', null, { timeout: 8000, label: 'R5: camera did not turn on (fake device)' });
  await pollUntil(page, () => {
    const sends = (window).__TEST_DC_SENDS__.map((s) => { try { return JSON.parse(s); } catch { return {}; } }).filter((m) => m.type === 'live-frame');
    const ids = new Set(sends.map((m) => m.id));
    return ids.size >= 2;
  }, null, { timeout: 8000, label: 'R5: no frames went over the data channel' });
  const frame = await page.evaluate(async () => {
    const sends = (window).__TEST_DC_SENDS__.map((s) => { try { return JSON.parse(s); } catch { return {}; } }).filter((m) => m.type === 'live-frame');
    const id = sends[0].id;
    const parts = sends.filter((m) => m.id === id).sort((a, b) => a.part - b.part);
    const b64 = parts.map((m) => m.data).join('');
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = `data:image/jpeg;base64,${b64}`; });
    return { parts: parts.length, declared: parts[0].parts, w: img.naturalWidth, h: img.naturalHeight, jpeg: b64.startsWith('/9j/'),
      pref: localStorage.getItem('parley.liveCamera'), preview: document.getElementById('agent-presence')?.dataset.content === 'camera' };
  });
  assert(frame.jpeg && frame.parts === frame.declared, `R5 a frame reassembles to a JPEG: ${JSON.stringify(frame)}`);
  assert(Math.max(frame.w, frame.h) <= 796 && Math.min(frame.w, frame.h) >= Math.min(448, Math.min(frame.w, frame.h)), `R5 frame size: ${JSON.stringify(frame)}`);
  assert(frame.pref === '1' && frame.preview, `R5 remembered + self-view: ${JSON.stringify(frame)}`);
  log(`R5 camera on: ${frame.w}×${frame.h} JPEG frames in ${frame.parts} piece(s) over the data channel; choice remembered`);
  await page.waitForTimeout(300);

  await hangUp(page);
  await pollUntil(page, () => document.getElementById('agent-presence')?.hidden === true, null, { timeout: 5000, label: 'R5: the panel stayed after hang-up' });
  mock.pushEnvelope({ ...card, artifact_cause: 'updated',
    capture: { ...capture, status: 'complete', duration_ms: 65000, frame_count: 3 } });
  await pollUntil(page, sel => document.querySelector(sel + ' .artifact-card-sub')?.textContent === 'Live call · 1:05 · with video',
    selector, { timeout: 5000, label: 'R5: missing final duration/video' });
  assert(await recordingRow.evaluate((row, sel) => row.isConnected && document.querySelectorAll(sel).length === 1, selector),
    'R5: the recording card was replaced or duplicated');
  log('R5 the recording card gained duration and video in place');
  const stopped = await page.evaluate(async () => (await import('/build/audio/realtime/liveCamera.mjs')).isOn());
  assert(stopped === false, 'R5: the camera kept running after hang-up');
  await page.evaluate(() => { (window).__TEST_FAKE_PC__ = null; });

  await openConnectedCall(page, 'live');
  await pollUntil(page, () => document.querySelector('#agent-presence .live-cam-btn')?.getAttribute('aria-pressed') === 'true', null, { timeout: 8000, label: 'R5: the remembered camera did not come back on the next call' });
  p = await panel();
  assert(p.rec === 'Text only', 'R5: next call uses Text only');
  assert(!p.notice, `R5: the notice must not repeat: ${JSON.stringify(p)}`);
  await hangUp(page);
  await pollUntil(page, () => document.getElementById('agent-presence')?.hidden === true, null, { timeout: 5000, label: 'R5: panel after the second hang-up' });
  log('R5 hang-up stops the camera; the next call remembers it');
  await page.evaluate(() => { try { localStorage.removeItem('parley.liveCamera'); } catch {} });
  await page.evaluate(() => {
    window.__TEST_FAKE_PC__ = null;
    document.getElementById('btn-call-mode').click();
  });
  await page.click('[data-call-private]');
  await page.evaluate(() => {
    document.getElementById('settings-advanced-toggle').click();
    if (document.getElementById('call-mode-menu').hidden) document.getElementById('btn-call-mode').click();
  });
  await page.waitForSelector('[data-call-private][aria-checked=true]');
  await page.keyboard.press('Escape');
  const privateOffer = offer();
  await openConnectedCall(page, 'live');
  assert(await privateOffer === 'off', 'Off the record offer');
  await pollUntil(page, () => document.querySelector('#agent-presence .live-rec-dot')?.title === 'Off the record'
    && document.querySelector('#live-call-status')?.textContent.includes('Off the record'), null,
    { timeout: 5000, label: 'Missing off the record indicators' });
  await page.evaluate(() => window.__TEST_FAKE_PC__._setConnectionState('failed'));
  await pollUntil(page, () => !document.getElementById('call-dropped-banner').hidden
    && document.getElementById('agent-presence').hidden, null, { timeout: 5000, label: 'Missing dropped call state' });
  assert(offers === 3, 'A failed live peer must not place a replacement call');
  await resetServerSettings(page);
}
