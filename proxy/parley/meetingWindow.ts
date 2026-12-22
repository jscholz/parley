import type { MeetingLine } from './meetingLines.ts';

export interface Turn { speaker: number; start: number; end?: number; text: string }

// Times in turns are relative to origin. Only previously settled audio votes.
// Independent majorities allow two local fragments of one voice to reunite.
export function speakerLabels(turns: Turn[], rows: MeetingLine[], origin: number, until: number) {
  const known = rows.filter(r => r.peer === 'recorder' && r.settled && r.speaker);
  const labels = new Map<number, number>();
  // A finished recording without live labels keeps the provider's numbering.
  if (!known.length && until === Infinity) return labels;
  let next = 1;
  const scores = new Map<number, Map<number, number>>();
  const times = turns.map(t => origin + Math.round(t.start * 1000));
  let first = 0;
  for (const row of known.sort((a, b) => a.t_ms - b.t_ms)) {
    const stable = row.speaker!;
    next = Math.max(next, stable + 1);
    if (row.end_ms <= origin || row.t_ms >= until) continue;
    while (times[first + 1] <= row.t_ms) first++;
    for (let i = first; i < turns.length && times[i] < row.end_ms; i++) {
      const ms = Math.min(row.end_ms, times[i + 1] ?? until, until) - Math.max(row.t_ms, times[i]);
      if (ms <= 0) continue;
      const local = turns[i].speaker;
      const votes = scores.get(local) ?? new Map<number, number>();
      votes.set(stable, (votes.get(stable) ?? 0) + ms);
      scores.set(local, votes);
    }
  }
  for (const [i, { speaker }] of turns.entries()) {
    if (labels.has(speaker) || (until !== Infinity && times[i] < until)) continue;
    const best = [...(scores.get(speaker) ?? [])].sort((a, b) => b[1] - a[1])[0];
    labels.set(speaker, best?.[0] ?? next++);
  }
  return labels;
}

export function correctedLines(turns: Turn[], rows: MeetingLine[], start: number, end: number, origin = start) {
  const labels = speakerLabels(turns, rows, origin, start);
  // ffmpeg inserts one second of silence between context and new audio.
  const times = turns.map(t => origin + Math.round(t.start * 1000) - (origin < start ? 1000 : 0));
  return turns.flatMap((t, i) => {
    const t_ms = times[i];
    if (t_ms < start || t_ms >= end) return [];
    return [{ t_ms, end_ms: Math.max(t_ms + 1, Math.min(end, times[i + 1] ?? end)),
      text: t.text, speaker: labels.get(t.speaker) }];
  });
}
