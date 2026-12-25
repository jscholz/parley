/**
 * @fileoverview Which caret each dictated word belongs to (2026-12-25).
 *
 * A dictation take is split by the user's caret moves into SEGMENTS: each
 * begins at a stamp on the take's clock (seconds since its first sample) and
 * owns the words spoken from then until the next segment begins. A word goes
 * by its START time: one that began before a move belongs before it, however
 * late its text arrives; one that spans the move belongs where it began.
 * Pure (no DOM): dictate.ts owns the text, this decides only the split.
 */
import type { TimedWord } from './audio/shared/stt-provider.ts';

/** The words of each segment, in order. `starts` are the segments' stamps in
 *  the order they were made (non-decreasing); a word before the first stamp
 *  (there is none in practice: the first is the take's start) goes to the
 *  first segment. */
export function placeWords(words: readonly TimedWord[], starts: readonly number[]): TimedWord[][] {
  const parts: TimedWord[][] = starts.map(() => []);
  if (!parts.length) return parts;
  for (const w of words) {
    let i = starts.length - 1;
    while (i > 0 && w[1] < starts[i]) i--;
    parts[i].push(w);
  }
  return parts;
}

/** The words as one phrase. */
export function phrase(words: readonly TimedWord[]): string {
  return words.map((w) => w[0].trim()).filter(Boolean).join(' ');
}

/** Words the provider timed, or null when the event is untimed (no field, or
 *  none usable). A word with impossible times takes the previous word's end,
 *  so one bad word never untimes its neighbours. */
export function usableWords(words: readonly TimedWord[] | undefined): TimedWord[] | null {
  if (!Array.isArray(words) || !words.length) return null;
  const out: TimedWord[] = [];
  let last = -1;
  for (const w of words) {
    if (!Array.isArray(w) || typeof w[0] !== 'string' || !w[0].trim()) continue;
    const ok = Number.isFinite(w[1]) && Number.isFinite(w[2]) && w[1] >= 0 && w[2] >= w[1];
    if (ok) { out.push([w[0], w[1], w[2]]); last = w[2]; continue; }
    if (last >= 0) out.push([w[0], last, last]);
  }
  return out.length ? out : null;
}
