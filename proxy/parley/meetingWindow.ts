import type { MeetingLine } from './meetingLines.ts';

export interface Turn { speaker: number; start: number; text: string }

// One previous unit, padded/trimmed to five seconds plus a second of
// silence by ffmpeg. The pause keeps context out of the first new turn.
export const CONTEXT_MS = 6000;

export function correctedLines(turns: Turn[], rows: MeetingLine[], start: number, end: number, context?: number) {
  const offset = context == null ? 0 : CONTEXT_MS;
  const times = turns.map(t => Math.round(t.start * 1000));
  const scores = new Map<number, Map<number, number>>();
  let next = 1;
  for (const row of rows) {
    if (!row.speaker || !row.settled) continue;
    next = Math.max(next, row.speaker + 1);
    if (context == null || row.end_ms <= context || row.t_ms >= start) continue;
    for (const [i, t] of turns.entries()) {
      if (times[i] >= offset) break;
      const overlap = Math.min(row.end_ms - context, times[i + 1] ?? offset, offset - 1000)
        - Math.max(row.t_ms - context, times[i]);
      if (overlap <= 0) continue;
      const votes = scores.get(t.speaker) ?? new Map<number, number>();
      votes.set(row.speaker, (votes.get(row.speaker) ?? 0) + overlap);
      scores.set(t.speaker, votes);
    }
  }
  const pairs = [...scores].flatMap(([local, votes]) =>
    [...votes].map(([stable, ms]) => ({ local, stable, ms })));
  const labels = new Map<number, number>();
  const used = new Set<number>();
  for (const { local, stable } of pairs.sort((a, b) => b.ms - a.ms)) {
    if (labels.has(local) || used.has(stable)) continue;
    labels.set(local, stable);
    used.add(stable);
  }
  return turns.flatMap((t, i) => {
    if (times[i] < offset) return [];
    const t_ms = start + times[i] - offset;
    if (t_ms >= end) return [];
    if (!labels.has(t.speaker)) labels.set(t.speaker, next++);
    const until = times[i + 1] == null ? end : start + times[i + 1] - offset;
    return [{ t_ms, end_ms: Math.max(t_ms + 1, Math.min(end, until)), text: t.text, speaker: labels.get(t.speaker) }];
  });
}
