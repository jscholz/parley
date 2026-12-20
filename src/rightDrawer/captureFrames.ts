/**
 * @fileoverview A live call's camera frames in the doc reader
 * (docs/LIVE_VOICE.md §Recording): the frame at the audio's current time,
 * and a simple scrubber over the frames. Under the meeting player strip
 * of a call's transcript; absent when the call kept no frames (a call
 * with the camera off, every meeting).
 *
 * Frames are one JPEG a second named by their time on the call's clock —
 * the same clock the stitched audio starts at — so "the frame now" is the
 * newest frame at or before the audio's current time.
 */

import { apiUrl } from '../apiBase.ts';
import { acquireEngine, fmtClock, onAudioPurged, seekEngine } from './capturePlayer.ts';

export interface FrameRef { t_ms: number; bytes?: number }

/** Index of the frame showing at `tMs`: the newest at or before it, the
 *  first frame before the first one starts, -1 when there are none. */
export function frameIndexAt(frames: readonly FrameRef[], tMs: number): number {
  if (!frames.length) return -1;
  let lo = 0;
  let hi = frames.length - 1;
  if (tMs < frames[0].t_ms) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid].t_ms <= tMs) lo = mid; else hi = mid - 1;
  }
  return lo;
}

export function frameUrl(captureId: string, tMs: number): string {
  return apiUrl(`/api/parley/captures/${encodeURIComponent(captureId)}/frames/${tMs}.jpg`);
}

/** Frame lists, kept briefly: a call's frames can still go away (Delete
 *  audio here, or the storage sweep on the server), so an entry is reused
 *  for LIST_TTL_MS only, an empty answer is never kept, and a purge in
 *  this page drops it at once (live #8). */
export const LIST_TTL_MS = 60_000;
const listCache = new Map<string, { at: number; frames: FrameRef[] }>();
export function forgetFrames(captureId: string): void { listCache.delete(captureId); }
onAudioPurged(forgetFrames);

export async function fetchFrames(captureId: string, now = Date.now()): Promise<FrameRef[]> {
  const hit = listCache.get(captureId);
  if (hit && now - hit.at < LIST_TTL_MS) return hit.frames;
  try {
    const res = await fetch(apiUrl(`/api/parley/captures/${encodeURIComponent(captureId)}/frames`));
    if (!res.ok) return [];
    const body = await res.json();
    const frames = (Array.isArray(body?.frames) ? body.frames : [])
      .filter((f: any) => f && Number.isInteger(f.t_ms))
      .sort((a: FrameRef, b: FrameRef) => a.t_ms - b.t_ms);
    if (frames.length) listCache.set(captureId, { at: now, frames });
    else listCache.delete(captureId);
    return frames;
  } catch {
    return [];
  }
}

/** The strip. Returns at once (hidden); fills in when the list arrives. */
export function buildFrameStrip(captureId: string): HTMLElement {
  const strip = document.createElement('div');
  strip.className = 'doc-frames';
  strip.hidden = true;
  void fetchFrames(captureId).then((frames) => {
    if (!frames.length) return;
    strip.hidden = false;
    const img = document.createElement('img');
    img.className = 'doc-frames-img';
    img.alt = 'Camera frame';
    img.decoding = 'async';
    const row = document.createElement('div');
    row.className = 'doc-frames-row';
    const range = document.createElement('input');
    range.type = 'range';
    range.className = 'doc-frames-range';
    range.min = '0';
    range.max = String(frames.length - 1);
    range.step = '1';
    range.setAttribute('aria-label', 'Camera frames');
    const clock = document.createElement('span');
    clock.className = 'doc-frames-clock';
    row.append(range, clock);
    strip.append(img, row);

    const audio = acquireEngine(captureId).audio;
    let shownIdx = -1;
    const showIdx = (i: number) => {
      if (i < 0 || i === shownIdx) return;
      shownIdx = i;
      const f = frames[i];
      img.src = frameUrl(captureId, f.t_ms);
      range.value = String(i);
      clock.textContent = `${fmtClock(f.t_ms / 1000)} · ${i + 1}/${frames.length}`;
    };
    showIdx(frameIndexAt(frames, (audio.currentTime || 0) * 1000));
    // The engine outlives this strip (the reader re-renders often): a
    // listener whose strip is gone removes itself.
    const follow = () => {
      if (!strip.isConnected) {
        audio.removeEventListener('timeupdate', follow);
        audio.removeEventListener('seeked', follow);
        return;
      }
      showIdx(frameIndexAt(frames, (audio.currentTime || 0) * 1000));
    };
    audio.addEventListener('timeupdate', follow);
    audio.addEventListener('seeked', follow);
    // Scrubbing the frames moves the audio there too (one clock).
    range.addEventListener('input', () => {
      const i = Number(range.value);
      showIdx(i);
      seekEngine(captureId, frames[i].t_ms / 1000);
    });
  });
  return strip;
}
