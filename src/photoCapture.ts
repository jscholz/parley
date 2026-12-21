/**
 * @fileoverview "Take a photo" for the composer on a desktop browser.
 *
 * On a phone the Camera item clicks a hidden `<input capture>` and the OS
 * camera opens. A desktop browser ignores `capture` and shows a file
 * picker, so there the item opens this dialog instead: a live preview, a
 * shutter, Retake / Use photo. "Use photo" hands back a JPEG `File` that
 * the caller feeds to attachments.add() like any picked image.
 *
 * The camera is released on EVERY way out: close, Esc, Use photo, an
 * error, the page being hidden, and capture itself (the review step does
 * not keep the camera light on; Retake starts it again). Acquisition is
 * slow (permission prompt, warm-up), so `createCameraSession` counts
 * stops in `gen` and a stream that arrives after one is stopped at once —
 * the same pattern as the live-call camera (audio/realtime/liveCamera.ts,
 * fixed 2026-12-20).
 *
 * Strip-only TS (no enums / parameter properties / namespaces).
 */

import { facingOf, mirroredFor, nextCameraId } from './audio/realtime/liveCamera.ts';
import type { Facing } from './audio/realtime/liveCamera.ts';
import { icon } from './ui/icons.ts';

export const MAX_LONG_SIDE = 2048;
export const JPEG_QUALITY = 0.9;

/** Output size for a `w`×`h` frame: long side at most `max`, never upscaled. */
export function captureSize(w: number, h: number, max = MAX_LONG_SIDE): { w: number; h: number } {
  if (!(w > 0) || !(h > 0)) return { w: 0, h: 0 };
  const scale = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

/** `photo-20261220-143005.jpg` (local time). */
export function photoFileName(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `photo-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.jpg`;
}

/** Plain words for a getUserMedia failure, with the way out. */
export function photoErrorMessage(err: unknown): string {
  const name = (err as { name?: string })?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Camera access is blocked. Allow it in your browser’s site settings, or choose a file instead.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'No camera was found. You can choose a file instead.';
  }
  if (name === 'NotReadableError') {
    return 'The camera is in use by another app. Close it and try again, or choose a file instead.';
  }
  return 'The camera could not be started. You can choose a file instead.';
}

/** Desktop = a hover-capable fine pointer (the rule the old `.touch-only`
 *  CSS used), with a camera API to call. Touch keeps the native capture
 *  input, which opens the OS camera. */
export function usesCameraDialog(): boolean {
  try {
    if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return false;
    return !!navigator.mediaDevices?.getUserMedia;
  } catch { return false; }
}

function stopTracks(s: MediaStream | null): void {
  if (s) for (const t of s.getTracks()) { try { t.stop(); } catch { /* already */ } }
}

// ── The camera, without any DOM ─────────────────────────────────────

export interface MediaDevicesLike {
  getUserMedia(c: MediaStreamConstraints): Promise<MediaStream>;
  enumerateDevices(): Promise<MediaDeviceInfo[]>;
}

export interface CameraSession {
  /** Start (or restart, optionally on a given camera). Resolves with the
   *  stream, or null when it failed (onError said why) or a stop() came
   *  first (nothing is said). */
  start(deviceId?: string): Promise<MediaStream | null>;
  /** Stop everything now, including an acquisition still in flight. */
  stop(): void;
  stream(): MediaStream | null;
  /** The video input ids (labels are empty before permission). */
  inputs(): Promise<string[]>;
}

export function createCameraSession(md: MediaDevicesLike, onError: (e: unknown) => void = () => {}): CameraSession {
  let gen = 0;
  let current: MediaStream | null = null;
  return {
    async start(deviceId) {
      gen += 1;
      const my = gen;
      stopTracks(current);
      current = null;
      let s: MediaStream;
      try {
        s = await md.getUserMedia({
          video: deviceId
            ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
            : { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
      } catch (e) {
        if (my === gen) onError(e);
        return null;
      }
      if (my !== gen) { stopTracks(s); return null; }   // closed meanwhile: must not live on
      current = s;
      return s;
    },
    stop() {
      gen += 1;
      stopTracks(current);
      current = null;
    },
    stream() { return current; },
    async inputs() {
      try {
        const all = await md.enumerateDevices();
        return all.filter((d) => d.kind === 'videoinput').map((d) => d.deviceId).filter(Boolean);
      } catch { return []; }
    },
  };
}

// ── The dialog ──────────────────────────────────────────────────────

export type PhotoResult =
  | { kind: 'photo'; file: File }
  | { kind: 'fallback' }       // "Choose a file instead"
  | { kind: 'cancelled' };

let openDialog: (() => void) | null = null;

/** Open the camera dialog. Resolves once it closes. One at a time. */
export function openPhotoCapture(): Promise<PhotoResult> {
  openDialog?.();
  return new Promise((resolve) => {
    const prevFocus = document.activeElement as HTMLElement | null;
    const session = createCameraSession(navigator.mediaDevices, (e) => showError(photoErrorMessage(e)));
    let phase: 'live' | 'review' | 'error' = 'live';
    let facing: Facing = 'user';
    let deviceId: string | null = null;
    let shot: Blob | null = null;
    let shotUrl = '';
    let closed = false;

    const overlay = document.createElement('div');
    overlay.className = 'photo-cap-overlay';
    overlay.innerHTML = `
      <div class="photo-cap" role="dialog" aria-modal="true" aria-label="Take a photo">
        <div class="photo-cap-head">
          <div class="photo-cap-title">Take a photo</div>
          <button type="button" class="photo-cap-btn photo-cap-close" aria-label="Close" title="Close (Esc)">${icon('close', { size: 20 })}</button>
        </div>
        <div class="photo-cap-stage">
          <video class="photo-cap-video" muted playsinline autoplay aria-label="Camera preview"></video>
          <img class="photo-cap-shot" alt="Captured photo" hidden>
          <div class="photo-cap-msg" role="alert" hidden>
            <p class="photo-cap-msg-text"></p>
            <button type="button" class="photo-cap-btn photo-cap-fallback">Choose a file instead</button>
          </div>
        </div>
        <div class="photo-cap-bar">
          <button type="button" class="photo-cap-btn photo-cap-switch" aria-label="Switch camera" title="Switch camera" hidden>${icon('cameraSwitch', { size: 22 })}</button>
          <button type="button" class="photo-cap-shutter" aria-label="Take photo" title="Take photo" disabled></button>
          <button type="button" class="photo-cap-btn photo-cap-retake" hidden>Retake</button>
          <button type="button" class="photo-cap-btn photo-cap-use primary" hidden>Use photo</button>
        </div>
      </div>`;
    const q = <T extends HTMLElement>(sel: string) => overlay.querySelector(sel) as T;
    const box = q<HTMLElement>('.photo-cap');
    const video = q<HTMLVideoElement>('.photo-cap-video');
    const img = q<HTMLImageElement>('.photo-cap-shot');
    const msg = q<HTMLElement>('.photo-cap-msg');
    const msgText = q<HTMLElement>('.photo-cap-msg-text');
    const btnClose = q<HTMLButtonElement>('.photo-cap-close');
    const btnFallback = q<HTMLButtonElement>('.photo-cap-fallback');
    const btnSwitch = q<HTMLButtonElement>('.photo-cap-switch');
    const btnShutter = q<HTMLButtonElement>('.photo-cap-shutter');
    const btnRetake = q<HTMLButtonElement>('.photo-cap-retake');
    const btnUse = q<HTMLButtonElement>('.photo-cap-use');

    function finish(r: PhotoResult): void {
      if (closed) return;
      closed = true;
      session.stop();
      video.srcObject = null;
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onHide);
      if (shotUrl) URL.revokeObjectURL(shotUrl);
      overlay.remove();
      if (openDialog === close) openDialog = null;
      try { prevFocus?.focus?.(); } catch { /* gone */ }
      resolve(r);
    }
    const close = () => finish({ kind: 'cancelled' });
    openDialog = close;

    function render(): void {
      const live = phase === 'live';
      video.hidden = phase !== 'live';
      img.hidden = phase !== 'review';
      msg.hidden = phase !== 'error';
      btnShutter.hidden = phase === 'review' || phase === 'error';
      btnRetake.hidden = btnUse.hidden = phase !== 'review';
      if (!live) btnSwitch.hidden = true;
      video.classList.toggle('mirrored', mirroredFor(facing));
      box.dataset.phase = phase;
    }
    function showError(text: string): void {
      if (closed) return;
      session.stop();
      video.srcObject = null;
      phase = 'error';
      msgText.textContent = text;
      render();
      btnFallback.focus();
    }

    async function startCamera(id?: string): Promise<void> {
      phase = 'live';
      btnShutter.disabled = true;
      render();
      const s = await session.start(id);
      if (!s || closed) return;
      const track = s.getVideoTracks()[0];
      const settings = (track?.getSettings?.() || {}) as { facingMode?: string; deviceId?: string };
      deviceId = settings.deviceId || id || null;
      facing = facingOf(settings, track?.label || '');
      // A camera that is unplugged or revoked mid-dialog.
      track?.addEventListener('ended', () => {
        if (!closed && session.stream() === s) showError('The camera stopped. You can choose a file instead.');
      });
      video.srcObject = s;
      try { await video.play(); } catch { /* autoplay attribute covers it */ }
      if (closed || session.stream() !== s) return;
      render();
      btnShutter.disabled = !(video.videoWidth > 0);
      if (btnShutter.disabled) {
        video.addEventListener('loadedmetadata', () => { if (!closed && phase === 'live') btnShutter.disabled = false; }, { once: true });
      }
      // The switch control only when there is another camera to switch to.
      const ids = await session.inputs();
      if (closed || session.stream() !== s) return;
      btnSwitch.hidden = nextCameraId(ids, deviceId) === null;
      btnShutter.focus();
    }

    function capture(): void {
      const size = captureSize(video.videoWidth, video.videoHeight);
      if (!size.w) return;
      const canvas = document.createElement('canvas');
      canvas.width = size.w;
      canvas.height = size.h;
      const ctx = canvas.getContext('2d');
      if (!ctx) { showError('The photo could not be taken. You can choose a file instead.'); return; }
      ctx.drawImage(video, 0, 0, size.w, size.h);          // raw frame: never mirrored
      btnShutter.disabled = true;
      canvas.toBlob((blob) => {
        if (closed) return;
        if (!blob) { showError('The photo could not be taken. You can choose a file instead.'); return; }
        shot = blob;
        if (shotUrl) URL.revokeObjectURL(shotUrl);
        shotUrl = URL.createObjectURL(blob);
        img.src = shotUrl;
        session.stop();                                      // the camera light goes off for the review
        video.srcObject = null;
        phase = 'review';
        render();
        btnUse.focus();
      }, 'image/jpeg', JPEG_QUALITY);
    }

    function focusables(): HTMLElement[] {
      return Array.from(overlay.querySelectorAll<HTMLElement>('button'))
        .filter((b) => !(b as HTMLButtonElement).disabled && !b.hidden && !b.closest('[hidden]'));
    }
    function onKey(e: KeyboardEvent): void {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (e.key !== 'Tab') return;
      const list = focusables();
      if (!list.length) { e.preventDefault(); return; }
      const i = list.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (i <= 0 ? list.length - 1 : i - 1) : (i === -1 || i === list.length - 1 ? 0 : i + 1);
      e.preventDefault();
      list[next].focus();
    }
    function onVisibility(): void { if (document.hidden) close(); }
    function onHide(): void { close(); }

    btnClose.addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    btnFallback.addEventListener('click', () => finish({ kind: 'fallback' }));
    btnShutter.addEventListener('click', capture);
    btnRetake.addEventListener('click', () => { shot = null; void startCamera(deviceId || undefined); });
    btnUse.addEventListener('click', () => {
      if (!shot) return;
      finish({ kind: 'photo', file: new File([shot], photoFileName(), { type: 'image/jpeg' }) });
    });
    btnSwitch.addEventListener('click', async () => {
      const ids = await session.inputs();
      const next = nextCameraId(ids, deviceId);
      if (next && !closed) void startCamera(next);
    });

    document.addEventListener('keydown', onKey, true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onHide);
    document.body.appendChild(overlay);
    btnClose.focus();
    void startCamera();
  });
}
