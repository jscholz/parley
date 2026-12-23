/**
 * Live-call transcript rows in a chat (docs/LIVE_VOICE.md §Recording,
 * docs/ABSTRACT_AGENT_PROTOCOL.md §live-rows).
 *
 * What the user and the speech model said during a live voice call is
 * kept in the chat as Parley-owned rows: role `user` / `assistant`,
 * origin `live`. They are NOT agent turns — nothing here asks the agent
 * anything, and the agent does not see them in its own history (they are
 * Parley's rows in the agent's message store, never in the agent's own
 * conversation). What the agent learns about a call arrives with each
 * `ask_agent` request instead: a short digest of the call so far.
 *
 * The agent side is one OPTIONAL, append-only route:
 *
 *   POST /v1/live-rows  {chat_id, rows: [{item_id, role, text, at, capture_id?, interrupted?}]}
 *     → {rows: [{item_id, parley_id, created, created_at}]}
 *
 * idempotent on (capture_id or chat, item_id). A backend without it keeps
 * no chat rows; the call's transcript is still in its capture folder.
 *
 * After a successful append the proxy announces the NEW rows on the
 * stream as one envelope, so every open client draws them without a
 * refetch:
 *
 *   {type: 'live_rows', chat_id, rows: [{parley_id, item_id, role, content,
 *    created_at, origin: 'live', kind: 'live', capture_id?, interrupted?}]}
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { getUpstream } from './index.ts';
import { pushEnvelope } from './stream.ts';
import { clientChatId } from './artifacts.ts';

export interface LiveRowInput {
  /** The Realtime item id (conversation.item…), the row's identity. */
  item_id: string;
  role: 'user' | 'assistant';
  text: string;
  /** Epoch ms — when the line was said (the item began). */
  at: number;
  capture_id?: string;
  /** The user cut the model off: it did not say all of this. */
  interrupted?: boolean;
  live_ask?: unknown;
}

export interface LiveRowStored {
  role?: LiveRowInput['role'];
  item_id: string;
  parley_id: string;
  created: boolean;
  created_at: number;
}

export const MAX_ROWS_PER_CALL = 200;
const MAX_TEXT = 8000;
const CALL_TIMEOUT_MS = 3000;
// After a 404 the agent has no such route: do not ask on every line.
const UNSUPPORTED_BACKOFF_MS = 60_000;
let unsupportedUntil = 0;

type Caller = (path: string, body: unknown) => Promise<{ status: number; body: any } | null>;
let callerOverride: Caller | null = null;
let pushOverride: ((env: any) => void) | null = null;
export function __setLiveRowsCallerForTests(fn: Caller | null, push?: ((env: any) => void) | null): void {
  callerOverride = fn;
  pushOverride = push ?? null;
  unsupportedUntil = 0;
}

/** Validate + normalise. Drops (never throws on) a malformed row. */
export function cleanRows(raw: unknown): LiveRowInput[] {
  if (!Array.isArray(raw)) return [];
  const out: LiveRowInput[] = [];
  for (const r of raw.slice(0, MAX_ROWS_PER_CALL)) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, unknown>;
    const role = x.role === 'user' || x.role === 'assistant' ? x.role : null;
    const itemId = typeof x.item_id === 'string' ? x.item_id.trim().slice(0, 200) : '';
    const text = typeof x.text === 'string' ? x.text.trim().slice(0, MAX_TEXT) : '';
    const at = Number(x.at);
    if (!role || !itemId || !text || !Number.isFinite(at) || at <= 0) continue;
    out.push({
      item_id: itemId, role, text, at: Math.floor(at),
      ...(typeof x.capture_id === 'string' && x.capture_id ? { capture_id: x.capture_id } : {}),
      ...(x.live_ask ? { live_ask: x.live_ask } : {}), ...(x.interrupted === true ? { interrupted: true } : {}),
    });
  }
  // Time order: the store places each row at `at` anyway; sending them
  // in order keeps ties in the order they were said.
  return out.sort((a, b) => a.at - b.at);
}

async function call(body: unknown): Promise<{ status: number; body: any } | null> {
  if (callerOverride) return callerOverride('/v1/live-rows', body);
  if (Date.now() < unsupportedUntil) return { status: 404, body: null };
  const upstream = getUpstream();
  if (!upstream || typeof upstream.extension !== 'function') return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const r = await Promise.race([
      upstream.extension('POST', '/v1/live-rows', body),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CALL_TIMEOUT_MS); }),
    ]);
    if (r && (r.status === 404 || r.status === 405)) unsupportedUntil = Date.now() + UNSUPPORTED_BACKOFF_MS;
    return r as any;
  } catch (e) {
    console.warn(`[live-rows] append failed: ${String((e as Error)?.message || e)}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Append rows to `chatId` and announce the new ones. Returns what the
 *  store answered, or null when there is no store for them (no upstream,
 *  the route is missing, an error) — the caller's own copy (the call's
 *  capture folder) is unaffected either way. */
export async function appendLiveRows(chatId: string, rows: LiveRowInput[]): Promise<LiveRowStored[] | null> {
  if (!chatId || !rows.length) return [];
  const r = await call({ chat_id: chatId, rows });
  if (!r || r.status < 200 || r.status >= 300 || !r.body || !Array.isArray(r.body.rows)) return null;
  const stored: LiveRowStored[] = r.body.rows
    .filter((x: any) => x && typeof x.item_id === 'string' && typeof x.parley_id === 'string')
    .map((x: any) => ({
      ...(x.role ? { role: x.role } : {}),
      item_id: x.item_id, parley_id: x.parley_id, created: x.created === true,
      created_at: Number(x.created_at) || 0,
    }));
  const fresh = stored.flatMap(s => {
    const row = rows.find(r => r.item_id === s.item_id && (!s.role || r.role === s.role));
    return s.created && row ? [{ s, row }] : [];
  });
  if (fresh.length) {
    try {
      (pushOverride ?? pushEnvelope)({
        type: 'live_rows',
        chat_id: clientChatId(chatId),
        rows: fresh.map(({ s, row }) => {
          return {
            parley_id: s.parley_id, item_id: s.item_id, role: row.role, content: row.text,
            created_at: s.created_at || row.at / 1000, origin: 'live', kind: 'live',
            ...(row.capture_id ? { capture_id: row.capture_id } : {}),
            ...(row.live_ask ? { live_ask: row.live_ask } : {}),
            ...(row.interrupted ? { interrupted: true } : {}),
          };
        }),
      } as any);
    } catch { /* fanout unavailable (unit tests) */ }
  }
  return stored;
}

/** A JSON request body, collected as bytes and decoded ONCE (live #9: a
 *  per-chunk string join split multi-byte UTF-8 at chunk edges). Over
 *  `maxBytes` the rest is drained, not torn down, so the 413 reaches the
 *  client. Resolves `{status}` on failure. */
export function readJsonBody(req: IncomingMessage, maxBytes = 2_000_000): Promise<{ body: any } | { status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let n = 0;
    let over = false;
    req.on('data', (c: Buffer | string) => {
      if (over) return;
      const b = typeof c === 'string' ? Buffer.from(c) : c;
      n += b.length;
      if (n > maxBytes) { over = true; chunks.length = 0; return; }
      chunks.push(b);
    });
    req.on('end', () => {
      if (over) return resolve({ status: 413, error: 'body too large' });
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve({ body: text ? JSON.parse(text) : {} }); } catch { resolve({ status: 400, error: 'invalid json' }); }
    });
    req.on('error', () => resolve({ status: 400, error: 'request failed' }));
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** POST /api/parley/sessions/{chat}/live-rows — {rows: [...]}. The proxy
 *  route in front of the agent's append route, for any live-call client
 *  that is not the bundled audio bridge (the bridge's lines reach it
 *  through the call's capture, POST /captures/{id}/lines). */
export async function handleLiveRowsPost(req: IncomingMessage, res: ServerResponse, chatId: string): Promise<void> {
  const read = await readJsonBody(req);
  if ('status' in read) return sendJson(res, read.status, { error: read.error });
  const completion = read.body?.rows?.[0]?.completion;
  if (completion?.version === 1 && typeof completion.user_message_id === 'string') {
    const result = await call({ chat_id: chatId, rows: [{ completion }] });
    if (!result || result.status !== 200) return sendJson(res, 501, { error: 'completion unavailable' });
    pushEnvelope({ type: 'live_rows', chat_id: clientChatId(chatId), rows: [], completion } as any);
    return sendJson(res, 200, result.body);
  }
  const rows = cleanRows(read.body?.rows);
  if (!rows.length) return sendJson(res, 400, { error: 'rows required: [{item_id, role: user|assistant, text, at (ms)}]' });
  const stored = await appendLiveRows(chatId, rows);
  if (stored === null) return sendJson(res, 501, { error: 'the agent keeps no live-call rows (optional route /v1/live-rows)' });
  sendJson(res, 200, { rows: stored });
}
