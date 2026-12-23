// Inline artifact cards — the proxy half (2026-12-14). Spec for client
// authors: docs/ARTIFACTS.md.
//
// A document shown in a chat, and a meeting recorded in it, is a durable
// row of that chat's transcript (role 'notification', kind 'artifact')
// so every client can draw a card where it happened and jump from the
// document back to that place. The rows live in the agent's message
// store; the proxy is their only writer, because it is the one place
// every `doc_show` passes — the agent's display_doc tool, and the
// meeting pipeline's transcript pushes, which the agent never sees.
//
//   stream.ts   doc_show        → recordDocShown   → POST /v1/artifacts/show
//   capture.ts  lifecycle step  → syncCaptureArtifact → POST /v1/artifacts/capture
//   docShelf.ts / capture.ts    → lookupArtifacts  → POST /v1/artifacts/lookup
//
// Everything here degrades to "no card": an upstream without the
// `artifacts` routes (404), one that is down, or one that takes longer
// than CALL_TIMEOUT_MS answers null and the caller carries on exactly as
// it did before cards existed. Nothing here may throw into a caller.
//
// This module imports nothing from stream.ts / capture.ts / docShelf.ts
// (they all call into it).
import { getUpstream } from './index.ts';

/** A doc_show waits for its card id before it is fanned out, so this is
 *  the most a showing can be delayed by a slow or dead agent. */
export const CALL_TIMEOUT_MS = 1500;

export interface ArtifactRef {
  artifact_id: string;
  chat_id: string;
  created_at: number;
}

export interface ShowResult {
  /** null: the document belongs to a meeting whose card is withdrawn. */
  artifact_id: string | null;
  /** This showing made a new card (false: it refreshed an existing one). */
  created: boolean;
  cause: string;
  chat_id: string;
  previous_chat_id?: string;
}

export interface CaptureSyncResult {
  artifact_id: string | null;
  /** created | updated | moved | restored | removed | unchanged | none */
  cause: string;
  chat_id: string | null;
  previous_chat_id?: string;
}

export interface CaptureArtifactInput {
  capture_id: string;
  chat_id: string | null;
  /** The meeting should have a card (false: withdraw it). */
  present: boolean;
  /** The capture is gone for good — forget the card entirely. */
  purge?: boolean;
  /** false: keep an existing card in step, never make one. */
  create?: boolean;
  title?: string;
  live?: boolean;
  doc_id?: string;
  path?: string;
  format?: string;
  started_at?: number;
  /** Live calls only (docs/LIVE_VOICE.md §Recording): what the card
   *  says under its title — a call, how long, and whether the camera
   *  was recorded. Absent for meetings. */
  capture_kind?: 'live-call';
  duration_ms?: number;
  video?: boolean;
  text_only?: boolean;
}

type Caller = (path: string, body: unknown) => Promise<{ status: number; body: any } | null>;

let callerOverride: Caller | null = null;
/** Test seam: replace the agent call. `null` restores the real one. */
export function __setArtifactCallerForTests(fn: Caller | null): void {
  callerOverride = fn;
  unsupportedUntil = 0;
}

// After a 404 the agent does not have the routes; do not ask again on
// every doc_show. Short enough that a plugin update is picked up without
// a proxy restart.
const UNSUPPORTED_BACKOFF_MS = 60_000;
let unsupportedUntil = 0;

/** Whether a call would be attempted at all — lets stream.ts keep its
 *  synchronous fan-out when there is nobody to ask. */
export function artifactsReachable(): boolean {
  if (callerOverride) return true;
  if (Date.now() < unsupportedUntil) return false;
  const upstream = getUpstream();
  return !!upstream && typeof upstream.extension === 'function';
}

async function call(path: string, body: unknown): Promise<any | null> {
  if (!artifactsReachable()) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const doCall: Promise<{ status: number; body: any } | null> = callerOverride
      ? callerOverride(path, body)
      : getUpstream()!.extension!('POST', path, body);
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CALL_TIMEOUT_MS); });
    const r = await Promise.race([doCall, timeout]);
    if (!r) return null;
    if (r.status === 404 || r.status === 405) {
      unsupportedUntil = Date.now() + UNSUPPORTED_BACKOFF_MS;
      return null;
    }
    if (r.status < 200 || r.status >= 300 || !r.body || typeof r.body !== 'object') return null;
    return r.body;
  } catch (e) {
    console.warn(`[parley] artifacts ${path} failed: ${String((e as Error)?.message || e)}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The card for a `doc_show`. `docId` is the shelf's id for the document
 *  (docShelf.docIdFor) — the caller computes it, so shelf, cache and card
 *  agree on which document this is. */
export async function recordDocShown(env: any, docId: string): Promise<ShowResult | null> {
  if (!env || typeof env.chat_id !== 'string' || !env.chat_id || !docId) return null;
  const body = await call('/v1/artifacts/show', {
    chat_id: env.chat_id,
    doc_id: docId,
    title: typeof env.title === 'string' ? env.title : 'Document',
    format: typeof env.format === 'string' && env.format ? env.format : 'text',
    ...(typeof env.path === 'string' && env.path ? { path: env.path } : {}),
    ...(typeof env.source === 'string' && env.source ? { source: env.source } : {}),
    ...(typeof env.capture_id === 'string' && env.capture_id ? { capture_id: env.capture_id } : {}),
    ...(typeof env.live === 'boolean' ? { live: env.live } : {}),
    ...(typeof env.displayed_at === 'number' ? { displayed_at: env.displayed_at } : {}),
    ...(typeof env.started_at === 'number' ? { started_at: env.started_at } : {}),
  });
  if (!body || typeof body.created !== 'boolean') return null;
  return {
    artifact_id: typeof body.artifact_id === 'string' ? body.artifact_id : null,
    created: body.created,
    cause: String(body.cause || ''),
    chat_id: typeof body.chat_id === 'string' ? body.chat_id : env.chat_id,
    ...(typeof body.previous_chat_id === 'string' ? { previous_chat_id: body.previous_chat_id } : {}),
  };
}

export async function syncCaptureArtifact(input: CaptureArtifactInput): Promise<CaptureSyncResult | null> {
  const body = await call('/v1/artifacts/capture', input);
  if (!body || typeof body.cause !== 'string') return null;
  return {
    artifact_id: typeof body.artifact_id === 'string' ? body.artifact_id : null,
    cause: body.cause,
    // capture_changed routes by exact client ID, including the old chat on moves.
    chat_id: typeof body.chat_id === 'string' ? clientChatId(body.chat_id) : null,
    ...(typeof body.previous_chat_id === 'string' ? { previous_chat_id: clientChatId(body.previous_chat_id) } : {}),
  };
}

export interface ArtifactLookup {
  docs: Record<string, ArtifactRef>;
  captures: Record<string, ArtifactRef>;
}

/** Jump-back targets: the most recent card of each document and the card
 *  of each meeting. null = could not ask (callers then say nothing rather
 *  than something stale). */
/** The agent's store keeps chat ids bare (`<uuid>`); every client knows a
 *  Parley chat as `parley:<uuid>`. A bare id handed to a client opens a
 *  look-alike chat — the history reads fine (reads strip the prefix) but a
 *  send to it starts a NEW agent session (2026-12-18: a doc's "Chat" button
 *  opened Design Materials under its bare id; the next message landed in a
 *  stray "0 messages" session as well). Ids that already name a source pass
 *  through. */
export function clientChatId(id: string): string {
  return !id || id.includes(':') ? id : `parley:${id}`;
}

export async function lookupArtifacts(q: { docIds?: string[]; captureIds?: string[] }): Promise<ArtifactLookup | null> {
  const docIds = [...new Set((q.docIds || []).filter((x) => typeof x === 'string' && x))];
  const captureIds = [...new Set((q.captureIds || []).filter((x) => typeof x === 'string' && x))];
  if (!docIds.length && !captureIds.length) return { docs: {}, captures: {} };
  const body = await call('/v1/artifacts/lookup', { doc_ids: docIds, capture_ids: captureIds });
  if (!body) return null;
  const clean = (raw: any): Record<string, ArtifactRef> => {
    const out: Record<string, ArtifactRef> = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [k, v] of Object.entries(raw as Record<string, any>)) {
      if (v && typeof v.artifact_id === 'string' && typeof v.chat_id === 'string') {
        out[k] = { artifact_id: v.artifact_id, chat_id: clientChatId(v.chat_id), created_at: Number(v.created_at) || 0 };
      }
    }
    return out;
  };
  return { docs: clean(body.docs), captures: clean(body.captures) };
}
