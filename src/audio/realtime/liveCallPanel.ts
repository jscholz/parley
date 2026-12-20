/**
 * @fileoverview The small panel a LIVE voice call shows while it is up
 * (docs/LIVE_VOICE.md §Recording, §Camera): a visible "Recording" mark,
 * the camera control with its self-view, and — the first time on this
 * device — one plain sentence saying that live calls are recorded.
 *
 * Driven from controls.ts (call state) and the bridge's data-channel
 * envelopes (`live-recording`, `live-camera`). Other call modes never show
 * it. Strip-only TS.
 */

import * as camera from './liveCamera.ts';
import { log } from '../../util/log.ts';

const NOTICE_KEY = 'parley.liveRecordingNoticeSeen';
export const RECORDING_NOTICE = 'Live calls are recorded: both voices, what is said, and the camera while it is on are kept with this chat.';

const CAMERA_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h9A1.5 1.5 0 0 1 15 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 3 16.5z"/><path d="M15 10.5l6-3.5v10l-6-3.5"/></svg>';

export type RecordingState = 'pending' | 'on' | 'off';

let panel: HTMLElement | null = null;
let shown = false;
let recording: RecordingState = 'pending';
let recordingDetail = '';
let note = '';
let noteTimer: ReturnType<typeof setTimeout> | null = null;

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
    <video class="live-cam-preview" muted playsinline autoplay hidden></video>
    <div class="live-call-note" hidden></div>
    <div class="live-call-notice" hidden></div>`;
  const btn = el.querySelector('.live-cam-btn') as HTMLButtonElement;
  btn.addEventListener('click', () => { void toggleCamera(); });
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

function setPreview(stream: MediaStream | null): void {
  const v = panel?.querySelector('.live-cam-preview') as HTMLVideoElement | null;
  if (!v) return;
  v.srcObject = stream;
  v.hidden = !stream;
  if (stream) void v.play().catch(() => { /* muted autoplay */ });
}

async function startCamera(): Promise<void> {
  await camera.start({
    onPreview: setPreview,
    onState: () => paint(),
    onError: (msg) => showNote(msg, 10_000),
  });
  paint();
}

export async function toggleCamera(): Promise<void> {
  if (camera.isOn()) {
    camera.stop();
    camera.rememberCamera(false);
  } else {
    camera.rememberCamera(true);
    await startCamera();
    if (!camera.isOn()) camera.rememberCamera(false);
  }
  paint();
}

/** The live call is up: show the panel, the first-time notice, and turn
 *  the camera on if that was this device's last choice. */
export function show(): void {
  if (!panel) panel = build();
  if (shown) return;
  shown = true;
  recording = 'pending';
  recordingDetail = '';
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
  } else if (ev.type === 'live-camera' && ev.state === 'dropped') {
    showNote('The voice is not keeping up with the camera; some pictures were skipped (all are still recorded).');
  }
}

/** Test seam. */
export function _stateForTest(): { shown: boolean; recording: RecordingState } {
  return { shown, recording };
}
