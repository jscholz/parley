/**
 * @fileoverview The small panel a LIVE voice call shows while it is up
 * (docs/LIVE_VOICE.md §Recording, §Camera): a visible "Recording" mark,
 * the camera control with its self-view, and — the first time on this
 * device — one plain sentence saying that live calls are recorded.
 *
 * Driven from controls.ts (call state) and the bridge's data-channel
 * envelopes (`live-recording`, `live-camera`). Other call modes never show
 * it. The camera's picture is the floating self-view (selfView.ts), not a
 * part of this panel. Strip-only TS.
 */

import * as camera from './liveCamera.ts';
import * as selfView from './selfView.ts';
import * as conn from './realtime.ts';
import { log } from '../../util/log.ts';

const NOTICE_KEY = 'parley.liveRecordingNoticeSeen';
export const RECORDING_NOTICE = 'Live calls are recorded: both voices, what is said, and the camera while it is on are kept with this chat.';
/** Said when the camera turns on in a call: what the agent actually gets. */
export const SNAPSHOT_NOTE = 'The voice sees one snapshot a second from your camera, not video. Your agent gets the last few when it is asked something.';

const CAMERA_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h9A1.5 1.5 0 0 1 15 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 3 16.5z"/><path d="M15 10.5l6-3.5v10l-6-3.5"/></svg>';

export type RecordingState = 'pending' | 'on' | 'off';

/** What the "Keep going" button sends: the bridge turns it into the
 *  server's keepalive (audio-bridge/live_voice.py, `sage.keepalive`). */
export const KEEPALIVE_MESSAGE = Object.freeze({ type: 'live-keepalive' });

/** The idle warning's words. Pure. */
export function idleWarningLabel(secondsLeft: number): string {
  const s = Math.max(0, Math.ceil(secondsLeft));
  return s > 0 ? `Call ends in ${s} s` : 'Call ending…';
}

let panel: HTMLElement | null = null;
let shown = false;
let recording: RecordingState = 'pending';
let recordingDetail = '';
let note = '';
let noteTimer: ReturnType<typeof setTimeout> | null = null;
// The server's idle warning (Sage `idle_warning`): when the call will be
// closed for lack of speech, unless someone speaks or presses Keep going.
let idleEndsAt = 0;
let idleTimer: ReturnType<typeof setInterval> | null = null;

/** Whether the one-time "live calls are recorded" sentence is still due. */
export function noticeDue(): boolean {
  try { return localStorage.getItem(NOTICE_KEY) !== '1'; } catch { return true; }
}
function markNoticeSeen(): void {
  try { localStorage.setItem(NOTICE_KEY, '1'); } catch { /* private mode */ }
}

/** The recording mark's words. Pure. */
export function recordingLabel(state: RecordingState, detail = ''): string {
  if (state === 'on') return 'Recording';
  if (state === 'off') return detail ? `Not recording: ${detail}` : 'Not recording';
  return 'Starting recording…';
}

function build(): HTMLElement {
  const el = document.createElement('div');
  el.id = 'live-call-panel';
  el.className = 'live-call-panel';
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', 'Live call');
  el.innerHTML = `
    <div class="live-call-row">
      <span class="live-rec" role="status" aria-live="polite"><span class="live-rec-dot"></span><span class="live-rec-text"></span></span>
      <button type="button" class="live-cam-btn" aria-pressed="false" title="Camera">${CAMERA_SVG}<span class="live-cam-label">Camera</span></button>
    </div>
    <div class="live-idle" role="alert" hidden><span class="live-idle-text"></span><button type="button" class="live-idle-keep">Keep going</button></div>
    <div class="live-call-note" hidden></div>
    <div class="live-call-notice" hidden></div>`;
  const btn = el.querySelector('.live-cam-btn') as HTMLButtonElement;
  btn.addEventListener('click', () => { void toggleCamera(); });
  (el.querySelector('.live-idle-keep') as HTMLButtonElement).addEventListener('click', () => keepGoing());
  document.body.appendChild(el);
  return el;
}

function paint(): void {
  if (!panel) return;
  panel.hidden = !shown;
  panel.dataset.recording = recording;
  const text = panel.querySelector('.live-rec-text') as HTMLElement;
  const label = recordingLabel(recording, recordingDetail);
  if (text.textContent !== label) text.textContent = label;
  const btn = panel.querySelector('.live-cam-btn') as HTMLButtonElement;
  const on = camera.isOn();
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.classList.toggle('on', on);
  btn.title = on ? 'Turn the camera off' : 'Turn the camera on (one picture a second goes to the voice)';
  (panel.querySelector('.live-cam-label') as HTMLElement).textContent = on ? 'Camera on' : 'Camera';
  const idle = panel.querySelector('.live-idle') as HTMLElement;
  idle.hidden = !idleEndsAt;
  if (idleEndsAt) {
    const words = idleWarningLabel((idleEndsAt - Date.now()) / 1000);
    const t = idle.querySelector('.live-idle-text') as HTMLElement;
    if (t.textContent !== words) t.textContent = words;
  }
  const n = panel.querySelector('.live-call-note') as HTMLElement;
  n.hidden = !note;
  if (n.textContent !== note) n.textContent = note;
}

function showNote(text: string, ms = 8000): void {
  note = text;
  if (noteTimer) clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { note = ''; paint(); }, ms);
  paint();
}

function setIdleWarning(secondsLeft: number | null): void {
  if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
  idleEndsAt = secondsLeft != null && secondsLeft > 0 ? Date.now() + secondsLeft * 1000 : 0;
  if (idleEndsAt) idleTimer = setInterval(() => paint(), 1000);
  paint();
}

/** "Keep going": the call is wanted. The warning goes at once; the bridge
 *  tells the server (and says `live-idle-cleared` when it has). */
export function keepGoing(): void {
  conn.sendDataChannel({ ...KEEPALIVE_MESSAGE });
  setIdleWarning(null);
  log('[live-panel] keep going');
}

let endCall: () => void = () => {};
/** controls.ts hands in how to hang up (it imports this module, not the reverse). */
export function setEndCall(fn: () => void): void { endCall = fn; }

let sendingTimer: ReturnType<typeof setInterval> | null = null;
function paintSending(): void {
  selfView.setSending(camera.isOn() && camera.isSending(camera.lastFrameSentAt(), Date.now()));
}

const selfViewActions: selfView.SelfViewActions = {
  switchCamera: () => { void camera.switchCamera().then(() => paint()); },
  cameraOff: () => { void toggleCamera(); },
  endCall: () => { endCall(); },
};

function setPreview(stream: MediaStream | null): void {
  if (!stream) {
    selfView.hide();
    if (sendingTimer) { clearInterval(sendingTimer); sendingTimer = null; }
    return;
  }
  selfView.show(stream, selfViewActions, { mirrored: camera.mirroredFor(camera.currentFacing()), canSwitch: false });
  paintSending();
  if (!sendingTimer) sendingTimer = setInterval(paintSending, 1000);
  // Whether there is another camera to switch to (labels and ids are
  // complete only once permission was given, i.e. now).
  void camera.videoInputs().then((ids) => {
    if (camera.isOn() && stream.active) selfView.show(stream, selfViewActions, { mirrored: camera.mirroredFor(camera.currentFacing()), canSwitch: ids.length > 1 });
  });
}

let snapshotNoteShown = false;
async function startCamera(): Promise<void> {
  await camera.start({
    onPreview: setPreview,
    onState: () => paint(),
    onError: (msg) => showNote(msg, 10_000),
    onFrameSent: () => paintSending(),
  });
  if (camera.isOn() && !snapshotNoteShown) {
    snapshotNoteShown = true;
    showNote(SNAPSHOT_NOTE, 9000);
  }
  paint();
}

export async function toggleCamera(): Promise<void> {
  // isActive, not isOn: a press while the camera is still coming up (the
  // permission prompt, the remembered choice starting it) turns it off —
  // it must not start a second one (review 2026-12-20, live #1).
  if (camera.isActive()) {
    camera.stop();
    camera.rememberCamera(false);
  } else {
    camera.rememberCamera(true);
    await startCamera();
    if (!camera.isOn()) camera.rememberCamera(false);
  }
  paint();
  // The call button's icon (video vs audio) follows this device's choice.
  try { window.dispatchEvent(new CustomEvent('parley:call-camera-changed')); } catch { /* non-browser */ }
}

/** The live call is up: show the panel, the first-time notice, and turn
 *  the camera on if that was this device's last choice. */
export function show(): void {
  if (!panel) panel = build();
  if (shown) return;
  shown = true;
  snapshotNoteShown = false;
  // NOT a reset of the recording mark: the bridge's `live-recording` can
  // arrive before the peer reports connected (live #4); hide() resets it.
  const notice = panel.querySelector('.live-call-notice') as HTMLElement;
  if (noticeDue()) {
    notice.textContent = RECORDING_NOTICE;
    notice.hidden = false;
    markNoticeSeen();
  } else {
    notice.hidden = true;
  }
  paint();
  if (camera.wantsCamera()) void startCamera();
  log('[live-panel] shown');
}

/** The call ended (any way): camera off, panel gone. */
export function hide(): void {
  camera.stop();
  setPreview(null);
  // The next call starts from "Starting recording…" until its bridge says.
  recording = 'pending';
  recordingDetail = '';
  setIdleWarning(null);
  if (!shown) return;
  shown = false;
  note = '';
  paint();
  log('[live-panel] hidden');
}

/** A data-channel envelope from the bridge. */
export function onEnvelope(ev: any): void {
  if (!ev || typeof ev.type !== 'string') return;
  if (ev.type === 'live-recording') {
    recording = ev.state === 'on' ? 'on' : 'off';
    recordingDetail = typeof ev.detail === 'string' ? ev.detail : '';
    paint();
  } else if (ev.type === 'live-idle-warning') {
    const left = Number(ev.seconds_left);
    setIdleWarning(Number.isFinite(left) && left > 0 ? left : 60);
  } else if (ev.type === 'live-idle-cleared') {
    setIdleWarning(null);
  } else if (ev.type === 'live-camera' && ev.state === 'dropped') {
    showNote('The voice is not keeping up with the camera; some pictures were skipped (all are still recorded).');
  }
}

/** Test seam. */
export function _stateForTest(): { shown: boolean; recording: RecordingState; idleWarning: boolean } {
  return { shown, recording, idleWarning: idleEndsAt > 0 };
}
