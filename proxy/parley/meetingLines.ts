import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { CaptureError, captureDirPath, captureKind, getCapture } from './capture.ts';

export interface MeetingLine {
  source?: 'mic' | 'agent'; // absent on legacy mic lines
  item_id?: string;
  name?: string;
  interrupted?: boolean;
  peer: string;
  first: number;
  stop: number;
  settled: boolean;
  t_ms: number;
  end_ms: number;
  text: string;
  speaker?: number;
}

// Serialize all writers of transcript.md, including activation, segment
// completions and the final diarization commit. Never hold across STT.
const tails = new Map<string, Promise<void>>();
export function serializeTranscript<T>(id: string, work: () => Promise<T>): Promise<T> {
  const next = (tails.get(id) ?? Promise.resolve()).then(work);
  const tail = next.then(() => {}, () => {}).finally(() => {
    if (tails.get(id) === tail) tails.delete(id);
  });
  tails.set(id, tail);
  return next;
}

const file = (id: string) => join(captureDirPath(id), 'meeting-lines.json');

export async function meetingLines(id: string): Promise<MeetingLine[]> {
  try {
    const rows: MeetingLine[] = JSON.parse(await fs.readFile(file(id), 'utf8'));
    for (const row of rows) row.source ??= 'mic';
    return rows;
  }
  catch (e: any) { if (e.code === 'ENOENT') return []; throw e; }
}

function natural(n: unknown): n is number {
  return Number.isSafeInteger(n) && Number(n) >= 0;
}

// Called inside serializeTranscript. Recorder sequence numbers survive retries.
// Drop obsolete peer captions when migrating a recording to recorder lines.
export async function storeMeetingSpan(id: string, body: any): Promise<number> {
  const m = await getCapture(id);
  const writable = m.status === 'recording' || (m.status === 'transcribing' && !body.replace);
  if (captureKind(m) !== 'meeting' || !writable || m.diarized_at) {
    throw new CaptureError(409, 'expected a recording meeting');
  }
  const { peer, first, stop, lines } = body;
  const settled = body.replace === true;
  if (typeof peer !== 'string' || !/^[\w-]{1,128}$/.test(peer) ||
      !natural(first) || !natural(stop) || stop <= first || (!settled && stop !== first + 1) ||
      !Array.isArray(lines) || !lines.length || lines.length > 200) {
    throw new CaptureError(400, 'invalid meeting span');
  }
  const incoming = lines.map((l): MeetingLine => {
    if (!natural(l?.t_ms) || !natural(l.end_ms) || l.end_ms <= l.t_ms ||
        typeof l.text !== 'string' || !l.text.trim() || l.text.length > 8000 ||
        (l.speaker != null && (!natural(l.speaker) || !l.speaker))) {
      throw new CaptureError(400, 'invalid meeting line');
    }
    return { source: 'mic', peer, first, stop, settled, t_ms: l.t_ms, end_ms: l.end_ms,
      text: l.text.trim(), ...(l.speaker ? { speaker: l.speaker } : {}) };
  });
  const rows = (await meetingLines(id)).filter(l => l.source === 'agent' || l.peer === peer);
  const keep = rows.filter(l => {
    if (l.peer !== peer || l.stop <= first || stop <= l.first) return true;
    if (l.settled && settled && (first !== l.first || stop !== l.stop)) {
      throw new CaptureError(409, 'overlapping settled windows');
    }
    return !settled;
  });
  if (!settled && rows.some(l => l.peer === peer && l.first <= first && first < l.stop)) return rows.length;
  return save(id, keep.concat(incoming));
}

// SelfSpeechFilter input. These spans ARE the agent turns. Keep microphone
// words untouched on disk so rendering can retry after a bridge outage.
export async function storeSelfSpeechSpans(id: string, body: any) {
  const m = await getCapture(id);
  if (captureKind(m) !== 'meeting' || !m.linked_chat || body.chat_id !== m.linked_chat ||
      !['recording', 'transcribing'].includes(m.status) || m.diarized_at) {
    throw new CaptureError(409, 'expected active linked meeting');
  }
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 200)
    throw new CaptureError(400, 'invalid spans');
  const rows = await meetingLines(id);
  for (const l of body.lines) {
    if (!natural(l?.t_ms) || !natural(l.end_ms) || l.end_ms <= l.t_ms ||
        typeof l.item_id !== 'string' || !l.item_id || l.item_id.length > 256 ||
        typeof l.text !== 'string' || !l.text.trim() || l.text.length > 32000)
      throw new CaptureError(400, 'invalid self-speech span');
    const name = typeof l.name === 'string' ? l.name.replace(/[*\r\n]/g, '').trim().slice(0, 64) : '';
    const old = rows.find(r => r.source === 'agent' && r.item_id === l.item_id);
    const span: MeetingLine = { source: 'agent', peer: 'agent', first: 0, stop: 0, settled: true,
      item_id: l.item_id, t_ms: l.t_ms, end_ms: l.end_ms, name: name || 'Agent',
      text: l.text.trim(), interrupted: old?.interrupted || l.interrupted === true };
    if (old) Object.assign(old, span);
    else rows.push(span);
  }
  return save(id, rows);
}

async function save(id: string, rows: MeetingLine[]) {
  const result = rows.sort((a, b) => a.t_ms - b.t_ms);
  await fs.writeFile(file(id) + '.tmp', JSON.stringify(result));
  await fs.rename(file(id) + '.tmp', file(id));
  return result.length;
}
