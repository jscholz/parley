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
 *     rendered into transcript.md, and appended to the linked chat as
 *     Parley-owned rows (liveRows.ts);
 *   - the transcript doc is pushed to the Docs shelf like a meeting's
 *     (`doc_show`, source 'capture'), so the call's card opens it with
 *     the meeting player (audio + frames).
 *
 * capture.ts routes a live call's lifecycle hooks here by its kind
 * (setLiveCallHooks), never to captureTranscribe.ts.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  type CaptureManifest, CaptureError, captureDirPath, captureDurationMs, captureKind, displayTitle,
  finalizeCapture, getCapture, listCaptures, sendError, sendJson, setLiveCallHooks, setLiveLineCount,
  transcriptFilePath,
} from './capture.ts';
import { fmtLocalStamp, fmtOffset } from './captureTranscribe.ts';
import { appendLiveRows, readJsonBody, type LiveRowInput } from './liveRows.ts';
import { pushEnvelope } from './stream.ts';

export interface LiveLine {
  item_id: string;
  role: 'user' | 'assistant';
  text: string;
  /** ms since the call's recording began (capture clock). */
  t_ms: number;
  /** epoch ms. */
  at: number;
  interrupted?: boolean;
}

interface Cfg {
  pushFn?: (env: any) => void;
  appendRowsFn?: (chatId: string, rows: LiveRowInput[]) => Promise<unknown>;
  pushDebounceMs?: number;
  /** Speaker label for the model's lines in transcript.md. */
  voiceLabel?: string;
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
  return { item_id: itemId, role, text, t_ms: tMs, at, ...(x.interrupted === true ? { interrupted: true } : {}) };
}

/** Time order, ties in arrival order. */
function ordered(lines: LiveLine[]): LiveLine[] {
  return lines.map((l, i) => ({ l, i })).sort((a, b) => a.l.t_ms - b.l.t_ms || a.i - b.i).map((x) => x.l);
}

/** transcript.md of a live call. Pure: manifest + lines → markdown. The
 *  `**[+m:ss]**` token is the one the reader seeks the audio from. */
export function renderLiveTranscript(m: CaptureManifest, lines: LiveLine[], voiceLabel = 'Voice'): string {
  const live = m.status === 'recording' || m.status === 'transcribing' || m.status === 'pending';
  const frames = m.frames?.count ?? 0;
  const out: string[] = [`# ${displayTitle(m)}`, ''];
  if (live) {
    out.push('_Live call — in progress; lines appear as they are said._');
  } else {
    const parts = [`Recorded ${fmtLocalStamp(m.started_at)}`, fmtOffset(captureDurationMs(m))];
    parts.push(frames ? `camera on (${frames} frame${frames === 1 ? '' : 's'})` : 'audio only');
    out.push(`_Live call · ${parts.join(' · ')}_`);
  }
  out.push('');
  const reconnects = [...(m.live?.reconnects ?? [])].sort((a, b) => a.t_ms - b.t_ms);
  let ri = 0;
  for (const l of ordered(lines)) {
    while (ri < reconnects.length && reconnects[ri].t_ms <= l.t_ms) {
      out.push(`_[+${fmtOffset(reconnects[ri].t_ms)}] the voice service reconnected — the model started a fresh conversation_`, '');
      ri += 1;
    }
    const who = l.role === 'user' ? 'You' : voiceLabel;
    out.push(`**[+${fmtOffset(l.t_ms)}]** **${who}:** ${l.text}${l.interrupted ? ' _(cut off)_' : ''}`, '');
  }
  if (!lines.length) out.push(live ? '_Nothing said yet._' : '_Nothing was said._', '');
  if (!live && m.live?.ended?.reason && m.live.ended.reason !== 'hung up') {
    out.push(`_Ended: ${m.live.ended.reason}_`, '');
  }
  return out.join('\n');
}

let tmpCounter = 0;
async function writeTranscript(m: CaptureManifest): Promise<string> {
  const body = renderLiveTranscript(m, await readLines(m.id), cfg.voiceLabel);
  const file = transcriptFilePath(m.id);
  const tmp = `${file}.tmp-${process.pid}-${tmpCounter++}`;
  await fs.writeFile(tmp, body);
  await fs.rename(tmp, file);
  return body;
}

// ── doc push (debounced like the meeting pipeline's) ───────────────────
const lastPushAt = new Map<string, number>();
const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();

async function pushDoc(id: string, opts?: { immediate?: boolean }): Promise<void> {
  const debounce = cfg.pushDebounceMs ?? 1500;
  const last = lastPushAt.get(id) ?? 0;
  if (!opts?.immediate && Date.now() - last < debounce) {
    if (!pushTimers.has(id)) {
      pushTimers.set(id, setTimeout(() => {
        pushTimers.delete(id);
        void pushDoc(id, { immediate: true });
      }, debounce - (Date.now() - last)));
    }
    return;
  }
  const t = pushTimers.get(id);
  if (t) { clearTimeout(t); pushTimers.delete(id); }
  lastPushAt.set(id, Date.now());
  try {
    const m = await getCapture(id);
    if (m.status === 'discarded') return;
    const content = await fs.readFile(transcriptFilePath(id), 'utf8');
    const live = m.status === 'recording' || m.status === 'transcribing';
    (cfg.pushFn ?? pushEnvelope)({
      type: 'doc_show',
      chat_id: m.linked_chat || '',
      title: live ? `${displayTitle(m)} (live)` : displayTitle(m),
      content,
      format: 'markdown',
      path: transcriptFilePath(id),
      displayed_at: Date.now(),
      source: 'capture',
      capture_id: m.id,
      capture_kind: 'live-call',
      duration_ms: captureDurationMs(m),
      ...(m.frames?.count ? { frame_count: m.frames.count } : {}),
      live,
      started_at: m.started_at,
    });
  } catch (e) {
    console.warn(`[capture-live] doc push failed for ${id}: ${String(e)}`);
  }
}

/** Keep the call's lines: dedupe on item_id, append, re-render
 *  transcript.md, append the new ones to the chat as live rows. Returns
 *  how many were new. */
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
      await writeTranscript(await getCapture(id));
      void pushDoc(id);
      if (m.linked_chat) {
        const rows: LiveRowInput[] = fresh.map((l) => ({
          item_id: l.item_id, role: l.role, text: l.text, at: l.at, capture_id: id,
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
    await serial(id, async () => { await writeTranscript(await getCapture(id)); });
    await finalizeCapture(id);
    await serial(id, async () => { await writeTranscript(await getCapture(id)); });
    await pushDoc(id, { immediate: true });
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
    onActivated(m) {
      void serial(m.id, async () => { await writeTranscript(m); })
        .then(() => pushDoc(m.id, { immediate: true }))
        .catch((e) => console.warn(`[capture-live] ${m.id}: initial doc failed: ${String(e)}`));
    },
    onPatched(m) {
      void serial(m.id, async () => { await writeTranscript(await getCapture(m.id)); })
        .then(() => pushDoc(m.id, { immediate: true })).catch(() => { /* no transcript yet */ });
    },
    // Claim the stop (the capture parks in 'transcribing' for the moment
    // it takes to write the final transcript), then finish.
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
    sendJson(res, 200, { ok: true, ...(await appendLines(id, read.body?.lines)) });
  } catch (err) { sendError(res, err); }
}

/** Test seam. */
export function __resetLiveCallsForTests(): void {
  for (const t of pushTimers.values()) clearTimeout(t);
  pushTimers.clear();
  lastPushAt.clear();
}
