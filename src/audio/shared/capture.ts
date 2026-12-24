/**
 * @fileoverview Audio capture coordinator — single-owner MediaStream for the
 * whole app. Memo (MediaRecorder blob capture) and streaming (AudioWorklet +
 * Deepgram WS) both acquire through here rather than calling getUserMedia
 * directly. Centralizes:
 *
 *   - iOS AVAudioSession category prep (play-and-record before getUserMedia)
 *   - MediaStream ownership + track teardown
 *   - Screen Wake Lock, keyed on the owner tag, so any active capture
 *     (memo OR streaming) keeps the screen awake regardless of the user's
 *     "Pocket Lock / Stay Awake" setting. Layered on top of the
 *     setting-scoped hold via wakeLock.ts's ref-counted holders set.
 *   - Mutual exclusion: throws if called while active, so callers must
 *     release the prior mode before starting a new one — this forces
 *     explicit coordination (via memo.cancel() / deepgram.stop() paths)
 *     instead of letting two capture flows interleave
 *
 * The Apr 24 memo null-race bug — mediaRecorder getting nulled mid-await
 * by a concurrent cleanup path — was one symptom of capture state being
 * duplicated across modules. With this module as the single source of
 * truth for stream ownership, such races can't form: every teardown goes
 * through release(), which is idempotent and doesn't touch any other
 * module's local state.
 *
 * The AudioContext is NOT managed here — callers use the shared ctx from
 * unlock.ts (streaming) or create their own local ctx synchronously inside
 * the user gesture (memo, which needs the ctx BEFORE any await to avoid
 * losing iOS gesture state).
 */

import { log } from '../../util/log.ts';
import * as audioSession from './session.ts';
import * as wakeLock from '../../wakeLock.ts';
import * as settings from '../../settings.ts';

/** Merge the user's saved mic selection (the Settings "Input" picker →
 *  `micDevice`) into a caller's DSP constraints. `exact` on purpose:
 *  `ideal` falls back to the OS default silently, which is precisely
 *  the masked-failure shape the picker exists to prevent — acquire()
 *  instead catches the constraint failure, logs it, and retries on the
 *  default device so the fallback is visible in the log. */
export function withPreferredMic(
  constraints: MediaTrackConstraints,
  preferred: string,
): MediaTrackConstraints {
  if (!preferred) return constraints;
  return { ...constraints, deviceId: { exact: preferred } };
}

/** The error shapes getUserMedia raises when an exact deviceId can't be
 *  satisfied (device unplugged, or ids re-minted after a permissions
 *  change). Anything else — NotAllowedError above all — must surface. */
export function isMissingDeviceError(e: any): boolean {
  return e?.name === 'OverconstrainedError' || e?.name === 'NotFoundError';
}

/** The concrete input behind the browser's "default" entry, or '' when it
 *  cannot be told (no permission yet, or a browser with no such entry).
 *  Chrome's "default" pseudo-device can deliver nothing while the very
 *  device it names works when asked for by id (seen 2026-12-24: a Bluetooth
 *  speakerphone as the system input with the laptop lid closed). The
 *  default entry shares its groupId with the real device, so "Default"
 *  opens that device by id and still follows the system setting on the
 *  next acquisition. */
export function concreteDefaultMic(devices: Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'groupId'>[]): string {
  const inputs = devices.filter(d => d.kind === 'audioinput');
  const chosen = inputs.find(d => d.deviceId === 'default');
  if (!chosen?.groupId) return '';
  const real = inputs.filter(d => d.groupId === chosen.groupId && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  return real.length === 1 ? real[0].deviceId : '';
}

async function defaultMicId(): Promise<string> {
  try { return concreteDefaultMic(await navigator.mediaDevices.enumerateDevices()); } catch { return ''; }
}

/** Open a microphone: the saved choice if there is one, otherwise the
 *  device the system default points at; if that exact device cannot be
 *  opened, the browser's own default. */
export async function openMicrophone(constraints: MediaTrackConstraints, preferred: string, checkRaw = true): Promise<MediaStream> {
  const wanted = preferred || await defaultMicId();
  const asked = checkRaw && rawIsDead.has(wanted) && constraints.echoCancellation === false
    ? { ...constraints, echoCancellation: true } : constraints;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: withPreferredMic(asked, wanted) });
  } catch (e: any) {
    if (!wanted || !isMissingDeviceError(e)) throw e;
    log(`capture: ${preferred ? 'saved' : 'default'} mic ${wanted.slice(0, 8)}… unavailable (${e?.name}); falling back to the browser default`);
    return navigator.mediaDevices.getUserMedia({ audio: constraints });
  }
  // Seen 2026-12-24: Chrome on a Mac delivered pure silence from a Bluetooth
  // speakerphone when asked for unprocessed audio (echo cancelling off), yet
  // the same device worked through its processed path. A raw microphone that
  // delivers exactly nothing is reopened processed; the verdict is remembered
  // per device for this page, so the check costs one short look per device.
  if (checkRaw && asked.echoCancellation === false && !rawChecked.has(wanted)) {
    rawChecked.add(wanted);
    if (await deliversNothing(stream)) {
      rawIsDead.add(wanted);
      log(`capture: mic ${(wanted || 'default').slice(0, 8)}… is silent unprocessed; reopening through the browser's processed path`);
      stream.getTracks().forEach(track => track.stop());
      const processed = await navigator.mediaDevices.getUserMedia({ audio: withPreferredMic({ ...constraints, echoCancellation: true }, wanted) });
      // Still nothing: the device itself is not capturing (a Bluetooth
      // speakerphone asleep, a hardware mute). Say so instead of
      // transcribing silence.
      void deliversNothing(processed).then(dead => {
        if (!dead) return;
        const label = processed.getAudioTracks()[0]?.label || 'The microphone';
        log(`capture: ${label} delivers no sound on either path`);
        try { globalThis.dispatchEvent?.(new CustomEvent('parley:mic-silent', { detail: { label } })); } catch { /* no window */ }
      });
      return processed;
    }
  }
  return stream;
}

const rawChecked = new Set<string>();
const rawIsDead = new Set<string>();

/** True when the stream carries exact digital silence for `ms`: a live
 *  microphone always has a noise floor, so all-zero samples mean nothing is
 *  arriving. False whenever that cannot be told (no audio context, context
 *  not running, phones, where a second audio object disturbs the session). */
export async function deliversNothing(stream: MediaStream, ms = 400): Promise<boolean> {
  const Ctx = (globalThis as any).AudioContext || (globalThis as any).webkitAudioContext;
  if (!Ctx || !stream.getAudioTracks().length || /iPhone|iPad|iPod/.test(globalThis.navigator?.userAgent || '')) return false;
  let ctx: any;
  try {
    ctx = new Ctx();
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});
    if (ctx.state !== 'running') return false;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const until = performance.now() + ms;
    while (performance.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 50));
      analyser.getFloatTimeDomainData(samples);
      if (samples.some(v => v !== 0)) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    try { await ctx?.close(); } catch { /* already closed */ }
  }
}

let activeStream: MediaStream | null = null;
let activeOwner: string | null = null;
// Synchronous reservation slot so concurrent acquire() calls can't all
// pass the activeStream gate during the long await chain (prime ~1.5s +
// getUserMedia ~200ms). Without this, rapid tap sequences spawn parallel
// acquires that each create their own MediaStream — leaking mic-live
// tracks with no owner.
let pendingOwner: string | null = null;

/**
 * Acquire the shared MediaStream. Runs AVAudioSession prep + getUserMedia.
 * Throws if another owner currently holds it — caller must release first
 * (typically via releaseCaptureIfActive in main.ts, which tears down both
 * memo and streaming cleanly).
 *
 * @param {string} owner   - Short tag for diagnostics: 'memo' | 'streaming'.
 * @param {MediaTrackConstraints} constraints - Audio constraints (REQUIRED).
 *   Every caller declares its own DSP intent — no defaults. Standard policy
 *   for any mode that has both speaker output AND mic input on the SAME
 *   physical device (i.e. anywhere barge detection runs) is:
 *     { echoCancellation: true, noiseSuppression: false, autoGainControl: false }
 *   AEC removes speaker bleed (lets Silero VAD discriminate user voice from
 *   the agent's TTS playing through the same device). NS+AGC are off because
 *   they shape the spectrum / gain in ways Silero is sensitive to and can
 *   defeat barge detection by ducking real user speech to the noise floor.
 *   See history in realtime.ts comments for the v0.387/v0.389/v0.413 saga
 *   that landed this policy.
 */
export async function acquire(owner: string, constraints: MediaTrackConstraints, signal?: AbortSignal): Promise<MediaStream> {
  if (activeStream || pendingOwner) {
    throw new Error(`capture: already held by ${activeOwner ?? pendingOwner}; cannot acquire for ${owner}`);
  }
  // Reserve synchronously so concurrent callers hit the gate above
  // before any MediaStream is created. Cleared in finally so a thrown
  // error doesn't leave the slot stuck.
  signal?.throwIfAborted();
  pendingOwner = owner;
  // The browser prompt cannot be cancelled. Detach this reservation now,
  // and never let its eventual result mutate a newer owner's slot.
  const abandon = () => { pendingOwner = null; };
  signal?.addEventListener('abort', abandon, { once: true });
  try {
    audioSession.prepareForCapture();
    // iOS PWA cold-start: the FIRST getUserMedia call returns iPhone Mic
    // and BT inputs are hidden. Once-per-page-load throwaway prime cycle
    // exercises the audio session so the real getUserMedia below inherits
    // BT routing. No-op on non-iOS or if already primed. Cost: ~200 ms on
    // the first capture of a fresh page load.
    await audioSession.ensureIOSAudioSessionPrimed(signal);
    signal?.throwIfAborted();
    // Honor the Settings "Input" picker. Every capture mode funnels
    // through here, so this is the ONE place the selection is applied
    // (it used to be applied nowhere — the picker was decorative, and
    // capture always ran on the OS default input).
    const preferred = settings.get().micDevice;
    // The meeting recorder keeps its own acquisition exactly as it was: no
    // extra look at the stream and no reopening (its start is time-bounded
    // and it must never swap streams).
    const stream = await openMicrophone(constraints, preferred, owner !== 'meeting');
    if (signal?.aborted) {
      stream.getTracks().forEach(track => track.stop());
      throw signal.reason;
    }
    activeStream = stream;
    activeOwner = owner;
  } finally {
    signal?.removeEventListener('abort', abandon);
    if (!signal?.aborted) pendingOwner = null;
  }
  // Any active capture holds a wake-lock keyed on the owner tag. The user's
  // "Pocket Lock / Stay Awake" setting lives in a separate 'setting' key,
  // so capture-scoped holds layer on top without interfering: the OS
  // sentinel stays live whenever *any* holder is registered. Fire-and-
  // forget — the sentinel request itself is async but callers don't need
  // to block on it.
  wakeLock.acquire(owner);
  // Name the physical device we actually bound — the single most useful
  // line when "no audio through" reports come in (default-vs-picked,
  // BT-vs-built-in are invisible without it).
  const track = activeStream.getAudioTracks()[0];
  log(`capture: acquired by ${owner} (mic="${track?.label || 'unknown'}")`);
  return activeStream;
}

/**
 * Release the stream — stops all tracks, clears ownership. Idempotent:
 * calling when nothing is held is a no-op (common during shutdown paths
 * that try both memo + streaming teardown). Callers should also reset
 * their own module-local state (MediaRecorder, AudioWorkletNode, etc.);
 * capture only owns the stream itself.
 */
export function release(owner: string): void {
  if (!activeStream) return;
  // A stale cleanup must leave a different owner’s stream alone.
  if (activeOwner !== owner) {
    console.warn(`capture: release by ${owner} ignored (owner=${activeOwner})`);
    return;
  }
  try { activeStream.getTracks().forEach(t => t.stop()); } catch {}
  // Drop the wake-lock key we registered in acquire(). If other holders
  // (e.g. the user's 'setting' key) remain, the OS sentinel stays live.
  const priorOwner = activeOwner;
  if (priorOwner) wakeLock.release(priorOwner);
  log(`capture: released (was ${priorOwner})`);
  activeStream = null;
  activeOwner = null;
}

export function getActiveStream(): MediaStream | null { return activeStream; }
export function hasActive(): boolean { return activeStream !== null; }
export function currentOwner(): string | null { return activeOwner; }

// A paused or interrupted meeting can have no stream. Consult the recorder
// as well as the synchronous acquisition slot before changing any UI.
let recording = () => false;
let voiceActive = () => false;
export function setMeetingChecks(meeting: () => boolean, voice: () => boolean) {
  recording = meeting;
  voiceActive = voice;
}

export function meetingBlocks(startingMeeting = false): string | null {
  const owner = activeOwner ?? pendingOwner;
  if (startingMeeting) {
    return (owner && owner !== 'meeting') || voiceActive()
      ? 'Finish using the microphone before recording a meeting.' : null;
  }
  return owner === 'meeting' || recording()
    ? 'Stop the meeting recording before using the microphone.' : null;
}

export async function borrowTrack(source: 'meeting' | 'meeting-server') {
  const parent = activeStream;
  const original = parent?.getAudioTracks()[0];
  if (activeOwner !== 'meeting' || !original) throw Error('Meeting microphone unavailable.');
  const separate = source === 'meeting-server'
    ? await openMicrophone({ echoCancellation: true, noiseSuppression: false, autoGainControl: false }, settings.get().micDevice)
    : null;
  const track = separate ? separate.getAudioTracks()[0] : original.clone();
  function release() {
    if (separate) separate.getTracks().forEach(t => t.stop());
    else track?.stop();
  }
  if (!track || parent !== activeStream || original.readyState !== 'live') {
    release();
    throw Error('Meeting microphone unavailable.');
  }
  return { track, release };
}
