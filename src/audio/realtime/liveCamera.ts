/**
 * @fileoverview The camera in a live voice call (docs/LIVE_VOICE.md
 * §Camera). Off by default; the last choice is remembered per device.
 * While on, one JPEG a second goes to the audio bridge, which shows it to
 * the speech model and keeps it in the call's recording.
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
    out.push({ type: 'live-frame', id, part: i, parts, data: b64.slice(i * piece, (i + 1) * piece) });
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
  /** Self-view: the live stream (or null when the camera stops). */
  onPreview?: (stream: MediaStream | null) => void;
  /** Something the user should read (permission denied, no camera). */
  onError?: (message: string) => void;
  onState?: (on: boolean) => void;
  /** A frame went out on the data channel (the "agent can see this" cue). */
  onFrameSent?: (at: number) => void;
}

/** What the bridge is told when the camera stops in a live call: forget
 *  the frames taken so far, so none reaches the agent afterwards
 *  (audio-bridge/live_voice.py on_camera_off). */
export const CAMERA_OFF_MESSAGE = Object.freeze({ type: 'live-camera-off' });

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
let hooks: CameraHooks = {};
export const stats = { sent: 0, dropped: 0, failed: 0 };

let deviceId: string | null = null;
let facing: Facing = 'user';
let lastSentAt = 0;

export function isOn(): boolean { return !!stream; }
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

export async function start(h: CameraHooks = {}, opts: { deviceId?: string } = {}): Promise<boolean> {
  hooks = h;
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
    log('[live-camera] getUserMedia failed:', (e as Error)?.name || String(e));
    hooks.onError?.(cameraErrorMessage(e));
    hooks.onState?.(false);
    return false;
  }
  stream = s;
  const track = s.getVideoTracks()[0];
  const settings = track?.getSettings?.() || {};
  deviceId = (settings as { deviceId?: string }).deviceId || opts.deviceId || null;
  facing = facingOf(settings as { facingMode?: string }, track?.label || '');
  video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = s;
  try { await video.play(); } catch { /* a hidden helper; frames still decode */ }
  canvas = document.createElement('canvas');
  hooks.onPreview?.(s);
  hooks.onState?.(true);
  // A track that ends on its own (permission revoked, device unplugged).
  for (const t of s.getVideoTracks()) t.addEventListener('ended', () => { if (stream === s) stop(); });
  timer = setInterval(() => { void tick(); }, FRAME_INTERVAL_MS);
  void tick();
  log('[live-camera] on');
  return true;
}

/** Switch to the next camera (front ↔ back on a phone). Keeps the call and
 *  the frame clock; false when there is no other camera or it would not start. */
export async function switchCamera(): Promise<boolean> {
  if (!stream) return false;
  const next = nextCameraId(await videoInputs(), deviceId);
  if (!next) return false;
  const keep = hooks;
  stop({ silent: true });
  const ok = await start(keep, { deviceId: next });
  if (!ok) await start(keep);          // that camera would not start: back to the default one
  return ok;
}

/** Turn the camera off. In a live call the bridge is told to forget the
 *  frames it has (CAMERA_OFF_MESSAGE), unless `silent` (a camera switch:
 *  the camera stays on, only the device changes). */
export function stop(opts: { silent?: boolean } = {}): void {
  if (timer) { clearInterval(timer); timer = null; }
  const s = stream;
  stream = null;
  lastSentAt = 0;
  if (s && !opts.silent && conn.currentMode() === 'live') conn.sendDataChannel({ ...CAMERA_OFF_MESSAGE });
  if (s) for (const t of s.getTracks()) { try { t.stop(); } catch { /* already */ } }
  if (video) { video.srcObject = null; video = null; }
  canvas = null;
  busy = false;
  if (s && !opts.silent) {
    hooks.onPreview?.(null);
    hooks.onState?.(false);
    log(`[live-camera] off (sent ${stats.sent}, dropped ${stats.dropped})`);
  }
}

async function tick(): Promise<void> {
  if (!stream || !video || !canvas || busy) { if (stream && busy) stats.dropped += 1; return; }
  if (conn.dataChannelBufferedAmount() > BACKLOG_LIMIT) { stats.dropped += 1; return; }
  const size = frameSize(video.videoWidth, video.videoHeight);
  if (!size.w) return;                     // no frame decoded yet
  busy = true;
  try {
    canvas.width = size.w;
    canvas.height = size.h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, size.w, size.h);
    const b64 = canvas.toDataURL('image/jpeg', JPEG_QUALITY).split(',', 2)[1] || '';
    if (!b64) return;
    const id = nextId++;
    for (const m of framePieces(id, b64)) {
      if (!conn.sendDataChannel(m)) { stats.failed += 1; return; }
    }
    stats.sent += 1;
    lastSentAt = Date.now();
    hooks.onFrameSent?.(lastSentAt);
  } finally {
    busy = false;
  }
}
