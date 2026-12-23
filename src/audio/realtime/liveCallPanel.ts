import { type VoiceEvent, voiceMessage, voiceType } from './voiceProtocol.ts';
// Call lifecycle and bridge status. The shared presence owns the DOM.
import * as camera from './liveCamera.ts';
import * as presence from './agentPresence.ts';
import { toast } from '../../toast.ts';
import * as conn from './realtime.ts';
import { log } from '../../util/log.ts';

export type RecordingState = 'pending' | 'on' | 'off';

/** What the "Keep going" button sends: the bridge turns it into the
 *  server's keepalive (audio-bridge/live_voice.py, `sage.keepalive`). */
export const KEEPALIVE_MESSAGE = Object.freeze(voiceMessage.keepalive());

/** The idle warning's words. Pure. */
export function idleWarningLabel(secondsLeft: number): string {
  const s = Math.max(0, Math.ceil(secondsLeft));
  return s > 0 ? `Call ends in ${s} s` : 'Call ending…';
}

let shown = false;
let recording: RecordingState = 'pending';
let recordingDetail = '';
// The server's idle warning (Sage `idle_warning`): when the call will be
// closed for lack of speech, unless someone speaks or presses Keep going.
let idleEndsAt = 0;
let idleTimer: ReturnType<typeof setInterval> | null = null;

/** The recording mark's words. Pure. */
export function recordingLabel(state: RecordingState, detail = ''): string {
  if (state === 'on') return 'Recording';
  if (state === 'off') return detail ? `Not recording: ${detail}` : 'Not recording';
  return 'Starting recording…';
}

function paint(): void {
  if (!shown) return;
  const text = conn.activeCallSave() !== 'full';
  if (conn.activeCallSave() === 'off') presence.recording('private', 'Off the record');
  else presence.recording(text ? 'text' : recording, text ? 'Text only' : recordingLabel(recording, recordingDetail));
  presence.idleWarning(idleEndsAt ? idleWarningLabel((idleEndsAt - Date.now()) / 1000) : '', keepGoing);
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

let sendingTimer: ReturnType<typeof setInterval> | null = null;
function paintSending(): void {
  presence.setSending(camera.isOn() && camera.isSending(camera.lastFrameSentAt(), Date.now()));
}

const presenceActions: presence.CameraActions = {
  switchCamera: id => { void camera.switchCamera(id).then(() => paint()); },
};

function setPreview(stream: MediaStream | null): void {
  if (!stream) {
    presence.preview(null);
    if (sendingTimer) { clearInterval(sendingTimer); sendingTimer = null; }
    return;
  }
  presence.preview(stream, presenceActions, { mirrored: camera.mirroredFor(camera.currentFacing()), canSwitch: false });
  paintSending();
  if (!sendingTimer) sendingTimer = setInterval(paintSending, 1000);
  // Whether there is another camera to switch to (labels and ids are
  // complete only once permission was given, i.e. now).
  void camera.videoInputs().then((ids) => {
    if (camera.isOn() && stream.active) presence.preview(stream, presenceActions, { mirrored: camera.mirroredFor(camera.currentFacing()), canSwitch: ids.length > 1 });
  });
}

async function startCamera(): Promise<void> {
  await camera.start({
    onPreview: setPreview,
    onState: () => paint(),
    onError: (msg) => toast(msg, 'err'),
    onFrameSent: () => paintSending(),
  });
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

let connected = false;
export function show(ready: boolean): void {
  if (!shown) {
    shown = true;
    presence.open('call', toggleCamera);
    paint();
  }
  if (!ready || connected) return;
  connected = true;
  if (camera.wantsCamera()) void startCamera();
  log('[live-panel] shown');
}

/** The call ended (any way): camera off, panel gone. */
export function hide(): void {
  if (shown) {
    camera.stop();
    setPreview(null);
    presence.hide('call');
  }
  connected = shown = false;
  // The next call starts from "Starting recording…" until its bridge says.
  recording = 'pending';
  recordingDetail = '';
  setIdleWarning(null);
  log('[live-panel] hidden');
}

/** A data-channel envelope from the bridge. */
export function onEnvelope(ev: VoiceEvent): void {
  if (!ev || typeof ev.type !== 'string') return;
  if (ev.type === voiceType.recording) {
    recording = ev.state === 'on' ? 'on' : 'off';
    recordingDetail = typeof ev.detail === 'string' ? ev.detail : '';
    paint();
  } else if (ev.type === voiceType.warning) {
    const left = Number(ev.seconds_left);
    setIdleWarning(Number.isFinite(left) && left > 0 ? left : 60);
  } else if (ev.type === voiceType.cleared) {
    setIdleWarning(null);
  } else if (ev.type === voiceType.camera && ev.state === 'dropped') {
    toast('The agent skipped some camera snapshots.', 'err');
  }
}

/** Test seam. */
export function _stateForTest(): { shown: boolean; recording: RecordingState; idleWarning: boolean } {
  return { shown, recording, idleWarning: idleEndsAt > 0 };
}
