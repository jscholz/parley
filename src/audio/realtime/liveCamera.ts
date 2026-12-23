/**
 * @fileoverview The camera in a live voice call (docs/LIVE_VOICE.md
 * §Camera). Off by default; the last choice is remembered per device.
 * While on, one JPEG a second goes to the audio bridge, which shows it to
 * the speech model and keeps it only for Everything. Meetings supply
 * uploadFrame for capture storage and a separate channel when joined.
 *
 * Transport: the call's existing WebRTC DATA CHANNEL, one frame in JSON
 * pieces (`{type:'live-frame', id, part, parts, data}`; the bridge half is
 * audio-bridge/live_frames.py). Not a video track: the model and the
 * recording both want one still JPEG a second, and a track would carry
 * 30 fps that the bridge would have to decode and re-encode (CPU, a second
 * lossy pass, a resolution the browser picks). The page already holds the
 * frame as a JPEG; sending it is ~100 KB/s.
 *
 * Backpressure: a frame is DROPPED (and counted), never queued, while the
 * channel still has more than BACKLOG_LIMIT bytes waiting — a slow uplink
 * must not delay the call's audio-bearing envelopes behind video.
 *
 * Strip-only TS (no enums / parameter properties).
 */

import { voiceMessage } from './voiceProtocol.ts';
import * as conn from './realtime.ts';
import { log } from '../../util/log.ts';

export const FRAME_INTERVAL_MS = 1000;
export const MAX_LONG_SIDE = 768;
export const MIN_SHORT_SIDE = 448;
export const JPEG_QUALITY = 0.85;
/** Characters of base64 per data-channel message (well under every
 *  browser's and aiortc's message limit). */
export const PIECE_CHARS = 16000;
/** Bytes allowed to wait on the channel before a new frame is dropped. */
export const BACKLOG_LIMIT = 256 * 1024;
const PREF_KEY = 'parley.liveCamera';

/** Output size for a camera frame of `w`×`h`: the long side at most 768 px,
 *  the short side never below 448 px (unless the camera itself is smaller —
 *  never upscaled). A short side that 768 on the long side would push below
 *  448 (a very wide frame) wins: detail on the short side matters more to a
 *  model than a few pixels over 768. */
export function frameSize(w: number, h: number): { w: number; h: number } {
  if (!(w > 0) || !(h > 0)) return { w: 0, h: 0 };
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  let scale = Math.min(1, MAX_LONG_SIDE / long);
  if (short * scale < MIN_SHORT_SIDE) scale = Math.min(1, MIN_SHORT_SIDE / short);
  return { w: Math.round(w * scale), h: Math.round(h * scale) };
}

/** One frame (base64 JPEG) → the data-channel messages that carry it. */
export function framePieces(id: number, b64: string, piece = PIECE_CHARS): Array<Record<string, unknown>> {
  const parts = Math.max(1, Math.ceil(b64.length / piece));
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < parts; i++) {
    out.push(voiceMessage.frame(id, i, parts, b64.slice(i * piece, (i + 1) * piece)));
  }
  return out;
}

/** The remembered choice (localStorage, per device). Default off. */
export function wantsCamera(): boolean {
  try { return localStorage.getItem(PREF_KEY) === '1'; } catch { return false; }
}
export function rememberCamera(on: boolean): void {
  try { localStorage.setItem(PREF_KEY, on ? '1' : '0'); } catch { /* private mode */ }
}

export interface CameraHooks {
  /** Meetings own a separate peer that can change while recording. */
  meetingChannel?: () => RTCDataChannel | undefined;
  uploadFrame?: (jpeg: Blob, takenAt: number) => Promise<void>;
  /** Self-view: the live stream (or null when the camera stops). */
  onPreview?: (stream: MediaStream | null) => void;
  /** Something the user should read (permission denied, no camera). */
  onError?: (message: string) => void;
  onState?: (on: boolean) => void;
  /** A frame went out on the data channel or reached capture storage. */
  onFrameSent?: (at: number) => void;
}

/** What the bridge is told when the camera stops in a live call: forget
 *  the frames taken so far, so none reaches the agent afterwards
 *  (audio-bridge/live_voice.py on_camera_off). */
export const CAMERA_OFF_MESSAGE = Object.freeze(voiceMessage.cameraOff());

/** Which way a camera faces, from its track settings. Desktop webcams say
 *  nothing; they face the user. */
export type Facing = 'user' | 'environment';
export function facingOf(settings: { facingMode?: string } | null | undefined, label = ''): Facing {
  const f = settings?.facingMode;
  if (f === 'environment') return 'environment';
  if (f === 'user') return 'user';
  return /\bback\b|rear|environment/i.test(label) ? 'environment' : 'user';
}

/** The self-view is a mirror for a camera that faces the user (what people
 *  expect to see), and not for one that faces away. The frames sent to the
 *  model are never mirrored: they are drawn from the raw video. */
export function mirroredFor(facing: Facing): boolean { return facing === 'user'; }

/** The camera after `currentId` in `ids` (wrapping); null when there is no other. */
export function nextCameraId(ids: readonly string[], currentId: string | null): string | null {
  const list = ids.filter(Boolean);
  if (list.length < 2) return null;
  const i = currentId ? list.indexOf(currentId) : -1;
  return list[(i + 1) % list.length];
}

/** "Sending" for the cue: a frame went out within the last 2.5 s. */
export const SENDING_WINDOW_MS = 2500;
export function isSending(lastSentAt: number, now: number): boolean {
  return lastSentAt > 0 && now - lastSentAt <= SENDING_WINDOW_MS;
}

// Frame ids only ever grow for the life of the page: the bridge ignores a
// piece of an older frame than the newest it has seen.
let nextId = 1;
let stream: MediaStream | null = null;
let video: HTMLVideoElement | null = null;
let canvas: HTMLCanvasElement | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;
let uploadingBytes = 0;
let inFlight = 0;
let unwatch: (() => void) | null = null;
let hooks: CameraHooks = {};
export const stats = { sent: 0, dropped: 0, failed: 0 };

let deviceId: string | null = null;
let facing: Facing = 'user';
let lastSentAt = 0;

// ── Lifecycle: one operation at a time, and every stop wins ──────────
//
// Acquiring a camera is slow (permission prompt, hardware warm-up), and
// the user can hang up, press Camera again or switch cameras meanwhile.
// Two rules keep that safe (reviews of 2026-12-20: a stop() during a
// pending getUserMedia used to be a no-op, so the camera came on AFTER
// the call ended; a double start leaked a stream and its timer; a stop
// during a switch let the switch bring the camera back):
//   1. `gen` counts stops. Every start/switch notes the gen it began in
//      and, after EVERY await, gives up if a stop has happened since —
//      stopping the tracks of a stream it acquired too late.
//   2. start and switch run one after another (`chain`); stop never
//      waits: it is synchronous and immediate.
// `wanted` is the user's intent (on from start() until stop()), so a
// toggle while the camera is still coming up turns it OFF instead of
// starting a second one.
let gen = 0;
let wanted = false;
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.then(() => undefined, () => undefined);
  return run;
}

/** Test seam: what a stop sends to the bridge and which call mode is up. */
let deps = {
  send: (m: Record<string, unknown>): boolean => conn.sendDataChannel(m),
  mode: (): string | null => conn.currentMode(),
};
export function _setDepsForTest(d: Partial<typeof deps>): void { deps = { ...deps, ...d }; }

export function isOn(): boolean { return !!stream; }
/** On, or on its way (start() called and not stopped since). */
export function isActive(): boolean { return wanted || !!stream; }
export function currentFacing(): Facing { return facing; }
export function lastFrameSentAt(): number { return lastSentAt; }

/** The cameras this device has (labels may be empty before permission). */
export async function videoInputs(): Promise<string[]> {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput').map((d) => d.deviceId).filter(Boolean);
  } catch { return []; }
}

/** Plain words for a getUserMedia failure. The call goes on audio-only. */
export function cameraErrorMessage(err: unknown): string {
  const name = (err as { name?: string })?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Camera permission was denied. The call continues with audio only.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'No camera was found. The call continues with audio only.';
  }
  if (name === 'NotReadableError') return 'The camera is in use by another app. The call continues with audio only.';
  return 'The camera could not be started. The call continues with audio only.';
}

function stopTracks(s: MediaStream | null): void {
  if (s) for (const t of s.getTracks()) { try { t.stop(); } catch { /* already */ } }
}

/** Turn the camera on. Resolves true once it is on; false when it could
 *  not start, or was stopped before it got there. */
export function start(h: CameraHooks = {}, opts: { deviceId?: string } = {}): Promise<boolean> {
  hooks = h;
  wanted = true;
  const my = gen;
  return serial(() => acquire(my, opts));
}

/** One acquisition, valid only while no stop() has happened since `my`. */
async function acquire(my: number, opts: { deviceId?: string }, report = true): Promise<boolean> {
  if (my !== gen) return false;
  if (stream) return true;
  let s: MediaStream;
  try {
    s = await navigator.mediaDevices.getUserMedia({
      video: opts.deviceId
        ? { deviceId: { exact: opts.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
        : { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
  } catch (e) {
    if (my !== gen) return false;          // stopped meanwhile: nothing to say
    log('[live-camera] getUserMedia failed:', (e as Error)?.name || String(e));
    if (report) {
      wanted = false;
      hooks.onError?.(cameraErrorMessage(e));
      hooks.onState?.(false);
    }
    return false;
  }
  if (my !== gen) {
    // Stopped (hung up, camera off) while the camera was coming up: this
    // stream must not live on.
    stopTracks(s);
    log('[live-camera] acquisition arrived after a stop; released');
    return false;
  }
  stream = s;
  const track = s.getVideoTracks()[0];
  const settings = track?.getSettings?.() || {};
  deviceId = (settings as { deviceId?: string }).deviceId || opts.deviceId || null;
  facing = facingOf(settings as { facingMode?: string }, track?.label || '');
  const v = document.createElement('video');
  video = v;
  v.muted = true;
  v.playsInline = true;
  v.srcObject = s;
  // Playback can stay pending while hidden. Don't block the acquisition
  // queue (including recovery) on the first decoded frame.
  void v.play().catch(() => {});
  watchTrack(s, track, my);
  canvas = document.createElement('canvas');
  hooks.onPreview?.(s);
  hooks.onState?.(true);
  if (timer) clearInterval(timer);
  timer = setInterval(() => { void tick(); }, FRAME_INTERVAL_MS);
  void tick();
  log('[live-camera] on');
  return true;
}

/** A muted track can unmute itself. If it is still muted on return,
 *  or ended altogether, reopen the same camera once visible. */
function watchTrack(s: MediaStream, track: MediaStreamTrack, my: number): void {
  function recover(): void {
    if (document.hidden || stream !== s) return;
    void serial(async () => {
      if (my !== gen || !wanted || stream !== s || document.hidden || (!hooks.uploadFrame && deps.mode() !== 'live')) return;
      if (track.readyState !== 'ended' && !track.muted) return;
      release();
      if (!await acquire(my, { deviceId: deviceId ?? undefined }) && my === gen) {
        stop({ force: true });
      }
    });
  }
  track.addEventListener('ended', recover);
  document.addEventListener('visibilitychange', recover);
  unwatch = () => {
    track.removeEventListener('ended', recover);
    document.removeEventListener('visibilitychange', recover);
  };
}

/** Switch to the next camera (front ↔ back on a phone). Keeps the call and
 *  the frame clock; false when there is no other camera or it would not
 *  start. When neither the next camera nor the default one starts, the
 *  camera is OFF — said to the user, the self-view and the bridge. */
export function switchCamera(requested?: string): Promise<boolean> {
  const my = gen;
  return serial(async () => {
    if (my !== gen || !stream) return false;
    const ids = await videoInputs();
    if (my !== gen || !stream) return false;     // stopped while enumerating
    const next = requested ? (ids.includes(requested) ? requested : null) : nextCameraId(ids, deviceId);
    if (!next) return false;
    release();                                   // the device changes; the camera stays "on"
    if (await acquire(my, { deviceId: next }, false)) return true;
    if (my !== gen) return false;
    if (await acquire(my, {}, false)) return false;   // back to the default camera
    if (my !== gen) return false;
    // Neither would start: finish turning it off properly.
    hooks.onError?.('The camera could not be switched. The call continues with audio only.');
    stop({ force: true });
    return false;
  });
}

/** Drop the current stream and its helpers, nothing else. */
function release(): MediaStream | null {
  if (timer) { clearInterval(timer); timer = null; }
  unwatch?.();
  unwatch = null;
  const s = stream;
  stream = null;
  lastSentAt = 0;
  stopTracks(s);
  if (video) { video.srcObject = null; video = null; }
  canvas = null;
  busy = false;
  return s;
}

/** Turn the camera off, now — including one that is still coming up or
 *  in the middle of a switch (those are cancelled). In a live call the
 *  bridge is told to forget the frames it has (CAMERA_OFF_MESSAGE). */
export function stop(opts: { force?: boolean } = {}): void {
  gen += 1;
  const was = wanted || !!stream || !!opts.force;
  wanted = false;
  const s = release();
  if (!was && !s) return;
  if (hooks.uploadFrame) {
    const channel = hooks.meetingChannel?.();
    if (channel?.readyState === 'open') {
      try { channel.send(JSON.stringify(CAMERA_OFF_MESSAGE)); } catch { /* peer closed */ }
    }
  } else if (deps.mode() === 'live') deps.send({ ...CAMERA_OFF_MESSAGE });
  hooks.onPreview?.(null);
  hooks.onState?.(false);
  log(`[live-camera] off (sent ${stats.sent}, dropped ${stats.dropped})`);
}

function noteSending(): void {
  lastSentAt = Date.now();
  hooks.onFrameSent?.(lastSentAt);
}

async function tick(): Promise<void> {
  if (!stream || !video || !canvas || busy) { if (stream && busy) stats.dropped += 1; return; }
  const track = stream.getVideoTracks()[0];
  if (track.muted || track.readyState === 'ended') return;
  const channel = hooks.meetingChannel?.();
  const share = channel?.readyState === 'open' && channel.bufferedAmount <= BACKLOG_LIMIT;
  const upload = hooks.uploadFrame && uploadingBytes <= BACKLOG_LIMIT && inFlight < 2;
  if (hooks.uploadFrame ? !upload && !share : conn.dataChannelBufferedAmount() > BACKLOG_LIMIT) {
    stats.dropped += 1;
    return;
  }
  const size = frameSize(video.videoWidth, video.videoHeight);
  if (!size.w) return;                     // no frame decoded yet
  const source = stream;
  busy = true;
  let encodingDone = false;
  try {
    canvas.width = size.w;
    canvas.height = size.h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, size.w, size.h);
    if (hooks.uploadFrame) {
      // Count outstanding HTTP bytes like bufferedAmount. The meeting sink owns any queued retries.
      const takenAt = Date.now();
      const jpeg = await new Promise<Blob | null>(resolve => canvas!.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
      if (!jpeg || stream !== source) return;
      // Encode once. Never deliver a pending read to a replacement peer.
      if (share) {
        const reader = new FileReader();
        reader.onload = () => {
          if (stream !== source || hooks.meetingChannel?.() !== channel ||
              channel.readyState !== 'open' || channel.bufferedAmount > BACKLOG_LIMIT) return;
          try {
            for (const piece of framePieces(nextId++, String(reader.result).split(',')[1])) {
              channel.send(JSON.stringify(piece));
            }
            // Only capture acknowledgements drive the meeting indicator.
          } catch { stats.failed += 1; }
        };
        reader.readAsDataURL(jpeg);
      }
      if (!upload) return;
      uploadingBytes += jpeg.size;
      inFlight++;
      encodingDone = true;
      busy = false;
      try { await hooks.uploadFrame(jpeg, takenAt); }
      finally { uploadingBytes -= jpeg.size; inFlight--; }
      if (stream !== source) return;
    } else {
      const b64 = canvas.toDataURL('image/jpeg', JPEG_QUALITY).split(',', 2)[1] || '';
      if (!b64) return;
      const id = nextId++;
      for (const m of framePieces(id, b64)) {
        if (!conn.sendDataChannel(m)) { stats.failed += 1; return; }
      }
    }
    stats.sent += 1;
    if (!hooks.uploadFrame) noteSending();
  } catch {
    stats.failed += 1;
  } finally {
    if (stream === source && !encodingDone) busy = false;
  }
}
