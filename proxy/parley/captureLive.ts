/**
 * Live voice calls as captures (kind 'live-call') — the proxy half of
 * docs/LIVE_VOICE.md §Recording. The audio bridge is the capture's
 * client (audio-bridge/live_recording.py); this module is the small
 * pipeline that replaces the meeting one for calls:
 *
 *   - the transcript is the CALL'S OWN text (the speech server's
 *     transcription of the user and the model's transcript of itself),
 *     posted as lines — nothing is sent to speech-to-text, nothing is
 *     diarized, the chat is not re-titled and no ingest turn is sent;
 *   - lines are kept in lines.jsonl (idempotent on the Realtime item id),
 *     and appended to the linked chat as Parley-owned rows (liveRows.ts).
 *     No transcript document is written. The chat keeps one call card,
 *     which opens the call player (src/transcript/callPlayer.ts: audio,
 *     frames, these lines from GET …/captures/{id}/lines).
 *
 * capture.ts routes a live call's lifecycle hooks here by its kind
 * (setLiveCallHooks), never to captureTranscribe.ts.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  type CaptureManifest, CaptureError, captureDirPath, captureKind,
  finalizeCapture, getCapture, listCaptures, sendError, sendJson, setLiveCallHooks, setLiveLineCount,
} from './capture.ts';
import { appendMeetingReplies } from './captureTranscribe.ts';
import { meetingLines } from './meetingLines.ts';
import { appendLiveRows, readJsonBody, type LiveRowInput } from './liveRows.ts';

export interface LiveLine {
  item_id: string;
  role: 'user' | 'assistant';
  text: string;
  /** ms since the call's recording began (capture clock). */
  t_ms: number;
  /** epoch ms. */
  at: number;
  interrupted?: boolean;
  live_ask?: unknown;
}

interface Cfg {
  appendRowsFn?: (chatId: string, rows: LiveRowInput[]) => Promise<unknown>;
}
let cfg: Cfg = {};

const MAX_LINES_PER_POST = 200;
const MAX_LINE_TEXT = 8000;

function linesPath(id: string): string { return path.join(captureDirPath(id), 'lines.jsonl'); }

// Per-capture order for line appends (read-dedupe-append must not
// interleave) — the same promise-chain shape capture.ts uses.
const tails = new Map<string, Promise<unknown>>();
function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const tail = tails.get(id) ?? Promise.resolve();
  const next = tail.then(fn, fn);
  const stored = next.then(() => undefined, () => undefined).then(() => { if (tails.get(id) === stored) tails.delete(id); });
  tails.set(id, stored);
  return next;
}

export async function readLines(id: string): Promise<LiveLine[]> {
  let raw = '';
  try { raw = await fs.readFile(linesPath(id), 'utf8'); } catch { return []; }
  const out: LiveLine[] = [];
  for (const l of raw.split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* torn tail line — skip */ }
  }
  return out;
}

function cleanLine(x: any, m: CaptureManifest): LiveLine | null {
  if (!x || typeof x !== 'object') return null;
  const role = x.role === 'user' || x.role === 'assistant' ? x.role : null;
  const itemId = typeof x.item_id === 'string' ? x.item_id.trim().slice(0, 200) : '';
  const text = typeof x.text === 'string' ? x.text.trim().slice(0, MAX_LINE_TEXT) : '';
  if (!role || !itemId || !text) return null;
  const tMs = Math.max(0, Math.floor(Number(x.t_ms) || 0));
  const at = Number(x.at) > 0 ? Math.floor(Number(x.at)) : m.started_at + tMs;
  return { item_id: itemId, role, text, t_ms: tMs, at, ...(x.live_ask ? { live_ask: x.live_ask } : {}), ...(x.interrupted === true ? { interrupted: true } : {}) };
}

/** Time order, ties in arrival order. */
function ordered(lines: LiveLine[]): LiveLine[] {
  return lines.map((l, i) => ({ l, i })).sort((a, b) => a.l.t_ms - b.l.t_ms || a.i - b.i).map((x) => x.l);
}

/** Dedupe by item_id, persist lines and mirror new ones to chat. */
export function appendLines(id: string, raw: unknown): Promise<{ added: number; total: number }> {
  return serial(id, async () => {
    const m = await getCapture(id);   // 404 on unknown ids
    if (captureKind(m) !== 'live-call') {
      throw new CaptureError(409, `capture ${id} is a ${captureKind(m)}; lines belong to live calls`);
    }
    // Frozen like its segments and frames (capture.ts putSegment/putFrame):
    // a finished, failed or discarded call takes no more lines (live #10).
    // The bridge delivers every line before its /stop, so nothing it sent
    // in time is refused.
    if (m.status !== 'recording' && m.status !== 'transcribing' && m.status !== 'pending') {
      throw new CaptureError(409, `capture ${id} is ${m.status}; its lines are frozen`);
    }
    const incoming = (Array.isArray(raw) ? raw : []).slice(0, MAX_LINES_PER_POST)
      .map((x) => cleanLine(x, m)).filter((x): x is LiveLine => !!x);
    const have = await readLines(id);
    const seen = new Set(have.map((l) => `${l.role}:${l.item_id}`));
    const fresh: LiveLine[] = [];
    for (const l of incoming) {
      const k = `${l.role}:${l.item_id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      fresh.push(l);
    }
    if (fresh.length) {
      await fs.appendFile(linesPath(id), fresh.map((l) => JSON.stringify(l)).join('\n') + '\n');
      await setLiveLineCount(id, have.length + fresh.length).catch(() => { /* bookkeeping */ });
      if (m.linked_chat) {
        const rows: LiveRowInput[] = fresh.map((l) => ({
          item_id: l.item_id, role: l.role, text: l.text, at: l.at, capture_id: id,
          ...(l.live_ask ? { live_ask: l.live_ask } : {}),
          ...(l.interrupted ? { interrupted: true } : {}),
        }));
        // Chat rows are a view of the capture's lines: a store that is
        // down or has no such route loses nothing the capture keeps.
        void Promise.resolve((cfg.appendRowsFn ?? appendLiveRows)(m.linked_chat, rows))
          .catch((e) => console.warn(`[capture-live] ${id}: chat rows not appended: ${String(e)}`));
      }
    }
    return { added: fresh.length, total: have.length + fresh.length };
  });
}

async function finish(id: string): Promise<void> {
  try {
    await serial(id, () => finalizeCapture(id));
  } catch (e) {
    console.warn(`[capture-live] ${id}: finish failed: ${String(e)}`);
    await finalizeCapture(id).catch(() => { /* already terminal */ });
  }
}

/** Wire the live-call hooks. Always on: unlike the meeting pipeline it
 *  needs no speech-to-text provider. */
export function initLiveCallCaptures(config?: Cfg): void {
  cfg = config ?? {};
  setLiveCallHooks({
    onStopRequested() { return true; },
    onStopCommitted(m) { void finish(m.id); },
  });
}

/** Boot: a call that a restart caught between stop and finish. */
export async function recoverLiveCalls(): Promise<void> {
  for (const row of await listCaptures()) {
    if (row.kind === 'live-call' && row.status === 'transcribing') void finish(row.id);
  }
}

/** POST /api/parley/captures/{id}/lines — {lines: [{item_id, role, text, t_ms, at?, interrupted?}]} */
export async function handleCaptureLines(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  try {
    const read = await readJsonBody(req);
    if ('status' in read) throw new CaptureError(read.status, read.status === 400 ? 'invalid json body' : read.error);
    if (read.body?.source === 'agent') {
      sendJson(res, 200, { ok: true, count: await appendMeetingReplies(id, read.body) });
      return;
    }
    sendJson(res, 200, { ok: true, ...(await appendLines(id, read.body?.lines)) });
  } catch (err) { sendError(res, err); }
}

/** Time-ordered call lines or current meeting spans. */
export async function handleCaptureLinesGet(_req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  try {
    const m = await getCapture(id);
    const lines = captureKind(m) === 'meeting' ? await meetingLines(id) : ordered(await readLines(id));
    sendJson(res, 200, { capture_id: id, lines });
  } catch (err) { sendError(res, err); }
}

/** Test seam. */
export function __resetLiveCallsForTests(): void { tails.clear(); }
