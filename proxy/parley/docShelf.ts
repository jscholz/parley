// Docs shelf — cross-device state for the right-drawer Docs panel
// (2026-10-24). Field: open documents differed across devices
//
// Two proxy-owned pieces:
//   1. The SHELF: which docs are open and in what tab order — metadata
//      only, one record per tenant at <dataHome>/doc-shelf.json. Every
//      device PUTs its shelf after a local change (debounced) and
//      applies the merged result when a `doc_shelf_changed` envelope
//      names a newer version. Merge rule: a writer that saw the current
//      version replaces it; a writer that did not gets a union (newest
//      updatedAt per doc wins, its order first, unknown ids appended).
//      The ACTIVE doc stays per device on purpose — two people reading
//      different pages of the same shelf is the normal case.
//   2. The CONTENT cache: every `doc_show` the proxy fans out is also
//      written to <dataHome>/docs/<id>.json, keyed by the client's own
//      doc id (djb2 of path, else title — identical algorithm to
//      src/rightDrawer/docStore.ts docIdFor, unit-tested for parity), so
//      a device that was asleep when the agent pushed a doc can still
//      open it from the shelf. Capture transcripts are rebuilt from
//      GET /captures/{id}/transcript instead (the client already knows how).
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dataHome } from '../dataHome.mjs';
import { pushEnvelope } from './stream.ts';
import { lookupArtifacts, type ArtifactLookup } from './artifacts.ts';

export interface ShelfDoc {
  id: string;
  title: string;
  path?: string;
  format: string;
  source?: string;
  captureId?: string;
  chatId?: string;
  /** The document's most recent transcript card (docs/ARTIFACTS.md) —
   *  "Show in chat" opens `artifactChatId` at
   *  GET …/messages?around=<artifactId>. Filled in by GET /docs/shelf from
   *  the agent's message store; a client may send it back, it is kept but
   *  never trusted over the store. */
  artifactId?: string;
  artifactChatId?: string;
  updatedAt: number;
}

/** A shelf entry that was closed (or evicted by the shelf cap) — the
 *  "Recently closed" section (2026-11-07). Proxy-owned, derived in
 *  mergeShelf from what each merge drops; newest first, capped. */
export interface ClosedDoc extends ShelfDoc { closedAt: number }

export interface ShelfState {
  version: number;
  updatedAt: number;
  by: string;
  order: string[];
  docs: Record<string, ShelfDoc>;
  closed: ClosedDoc[];
}
export const MAX_CLOSED_DOCS = 10;

export interface CachedDoc {
  id: string;
  title: string;
  content: string;
  format: string;
  path?: string;
  chat_id?: string;
  source?: string;
  capture_id?: string;
  displayed_at?: number;
  started_at?: number;
  duration_ms?: number;
  /** As on ShelfDoc.artifactId; `artifact_chat_id` is the chat it is in. */
  artifact_id?: string;
  artifact_chat_id?: string;
}

/** Sentinel chat id for the shelf envelope: stream.broadcast drops
 *  envelopes without a chat_id, and the shelf is tenant-wide. */
export const SHELF_CHAT_ID = 'parley:docs';
const MAX_SHELF_DOCS = 12;             // mirrors docStore.MAX_DOCS
const MAX_CACHED_DOC_BYTES = 1_500_000; // plugin caps doc_show at 1 MB

let rootResolver: () => string = () => dataHome();
export function setDocShelfRootForTests(fn: () => string): void { rootResolver = fn; }
const shelfPath = () => path.join(rootResolver(), 'doc-shelf.json');
const docsDir = () => path.join(rootResolver(), 'docs');
/** The content cache directory — the Artifacts search index reads it
 *  (artifactSearch.ts). */
export function cachedDocsDir(): string { return docsDir(); }
/** Fires after every cache write with the doc as written, so the
 *  Artifacts index stays current without importing this module's
 *  internals (and without a circular import). */
const cacheListeners: Array<(doc: CachedDoc) => void> = [];
export function onDocCached(cb: (doc: CachedDoc) => void): void { cacheListeners.push(cb); }

/** Same djb2 the client uses (docStore.docIdFor) — keep byte-identical. */
export function docIdFor(p: string | undefined, title: string): string {
  const key = (p && p.trim()) || `title:${(title || '').trim().toLowerCase()}`;
  let h = 5381;
  for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

const EMPTY: ShelfState = { version: 0, updatedAt: 0, by: '', order: [], docs: {}, closed: [] };

function sanitizeClosed(raw: unknown): ClosedDoc[] {
  if (!Array.isArray(raw)) return [];
  const out: ClosedDoc[] = [];
  for (const r of raw) {
    const d = sanitizeDoc(r);
    if (!d) continue;
    const closedAt = Number((r as any)?.closedAt);
    out.push({ ...d, closedAt: Number.isFinite(closedAt) ? closedAt : d.updatedAt });
  }
  return out.slice(0, MAX_CLOSED_DOCS);
}

export async function readShelf(): Promise<ShelfState> {
  try {
    const raw = JSON.parse(await fs.readFile(shelfPath(), 'utf8'));
    if (raw && typeof raw.version === 'number' && Array.isArray(raw.order) && raw.docs && typeof raw.docs === 'object') {
      return { version: raw.version, updatedAt: Number(raw.updatedAt) || 0, by: String(raw.by || ''), order: raw.order.filter((x: any) => typeof x === 'string'), docs: raw.docs, closed: sanitizeClosed(raw.closed) };
    }
  } catch { /* first run */ }
  return { ...EMPTY, order: [], docs: {}, closed: [] };
}

async function writeShelf(s: ShelfState): Promise<void> {
  await fs.mkdir(rootResolver(), { recursive: true });
  const tmp = `${shelfPath()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(s));
  await fs.rename(tmp, shelfPath());
}

const ARTIFACT_ID_RE = /^art_[0-9a-f]{12,64}$/;
const CHAT_ID_RE = /^[A-Za-z0-9._@:-]{1,128}$/;

function sanitizeDoc(d: any): ShelfDoc | null {
  if (!d || typeof d !== 'object' || typeof d.id !== 'string' || !d.id) return null;
  return {
    id: d.id,
    title: typeof d.title === 'string' && d.title ? d.title.slice(0, 300) : 'Document',
    ...(typeof d.path === 'string' && d.path ? { path: d.path.slice(0, 1000) } : {}),
    format: typeof d.format === 'string' && d.format ? d.format : 'text',
    ...(typeof d.source === 'string' && d.source ? { source: d.source } : {}),
    ...(typeof d.captureId === 'string' && d.captureId ? { captureId: d.captureId } : {}),
    ...(typeof d.chatId === 'string' && d.chatId ? { chatId: d.chatId } : {}),
    ...(typeof d.artifactId === 'string' && ARTIFACT_ID_RE.test(d.artifactId) ? { artifactId: d.artifactId } : {}),
    ...(typeof d.artifactChatId === 'string' && CHAT_ID_RE.test(d.artifactChatId) ? { artifactChatId: d.artifactChatId } : {}),
    updatedAt: Number.isFinite(Number(d.updatedAt)) ? Number(d.updatedAt) : Date.now(),
  };
}

/** Pure merge — the unit-tested heart. `incoming` is one device's view. */
export function mergeShelf(
  current: ShelfState,
  incoming: { base_version?: number; by?: string; order?: string[]; docs?: Record<string, any> | ShelfDoc[] },
  now = Date.now(),
  /** Captures that are never documents (live calls — owner, box round 1:
   *  only meetings are user-facing records). Left out of the open shelf
   *  and of Recently closed, BEFORE the lists are capped, so they cannot
   *  push real documents off; a device still holding one from before is
   *  told the shelf no longer has it, and closes it. */
  hiddenCaptures: ReadonlySet<string> = new Set(),
): ShelfState {
  const by = typeof incoming.by === 'string' ? incoming.by.slice(0, 64) : '';
  const shown = (d: ShelfDoc) => !(d.captureId && hiddenCaptures.has(d.captureId));
  const list: ShelfDoc[] = (Array.isArray(incoming.docs) ? incoming.docs : Object.values(incoming.docs || {}))
    .map(sanitizeDoc).filter((d): d is ShelfDoc => !!d && shown(d));
  const incomingDocs: Record<string, ShelfDoc> = {};
  for (const d of list) incomingDocs[d.id] = d;
  const incomingOrder = (Array.isArray(incoming.order) ? incoming.order : [])
    .filter((id) => typeof id === 'string' && incomingDocs[id]);
  for (const id of Object.keys(incomingDocs)) if (!incomingOrder.includes(id)) incomingOrder.push(id);

  let docs: Record<string, ShelfDoc>;
  let order: string[];
  if (incoming.base_version === current.version) {
    // The writer saw what it replaced: its view IS the shelf (this is how
    // a close propagates).
    docs = incomingDocs;
    order = incomingOrder;
  } else {
    // Concurrent writers: keep everything either knows, newest copy per doc.
    docs = Object.fromEntries(Object.entries(current.docs || {}).filter(([, d]) => shown(d)));
    for (const d of list) {
      const prev = docs[d.id];
      if (!prev || d.updatedAt >= prev.updatedAt) docs[d.id] = d;
    }
    order = [...incomingOrder];
    for (const id of current.order) if (docs[id] && !order.includes(id)) order.push(id);
    for (const id of Object.keys(docs)) if (!order.includes(id)) order.push(id);
  }
  // Shelf cap (newest-updated survive), same ceiling as the client.
  if (order.length > MAX_SHELF_DOCS) {
    const keep = new Set(Object.values(docs).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SHELF_DOCS).map((d) => d.id));
    order = order.filter((id) => keep.has(id));
    docs = Object.fromEntries(Object.entries(docs).filter(([id]) => keep.has(id)));
  }
  // Recently closed (2026-11-07): whatever this merge dropped — a close
  // from a device that knew the current version, or an eviction by the
  // shelf cap — goes to the front of the closed list; anything reopened
  // (back in `docs`) leaves it. Newest first, capped, proxy-owned: the
  // devices never send it. It is a history of what the agent showed and
  // the user put away, not a file browser (design note, same date).
  const prevClosed = Array.isArray(current.closed) ? current.closed : [];
  const dropped: ClosedDoc[] = Object.values(current.docs || {})
    .filter((d) => !docs[d.id])
    .map((d) => ({ ...d, closedAt: now }));
  const seen = new Set<string>();
  const closed: ClosedDoc[] = [];
  for (const c of [...dropped, ...prevClosed]) {
    if (docs[c.id] || seen.has(c.id)) continue;
    if (c.captureId && hiddenCaptures.has(c.captureId)) continue;
    seen.add(c.id);
    closed.push(c);
    if (closed.length >= MAX_CLOSED_DOCS) break;
  }
  return { version: current.version + 1, updatedAt: now, by, order, docs, closed };
}

/** Drop closed entries whose file no longer exists on this host. Only
 *  an absolute path is checked (a relative or virtual path cannot be
 *  judged here); capture transcripts are rebuilt from the capture API,
 *  so they are never judged by path. Read-time only — the record is
 *  left as is, so a file that comes back comes back. */
export async function pruneMissingClosed(closed: ClosedDoc[]): Promise<ClosedDoc[]> {
  const out: ClosedDoc[] = [];
  for (const c of closed) {
    if (c.source === 'capture' || !c.path || !path.isAbsolute(c.path)) { out.push(c); continue; }
    try { await fs.access(c.path); out.push(c); } catch { /* gone */ }
  }
  return out;
}

/** Serialized writer: PUTs from two devices in the same tick must not
 *  both read version N and both write N+1. */
let chain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => undefined);
  return p;
}

export async function updateShelf(incoming: Parameters<typeof mergeShelf>[1]): Promise<ShelfState> {
  return serialized(async () => {
    const current = await readShelf();
    const hidden = await hiddenCaptureIds().catch(() => new Set<string>());
    const next = mergeShelf(current, incoming, Date.now(), hidden);
    await writeShelf(next);
    try {
      pushEnvelope({ type: 'doc_shelf_changed', chat_id: SHELF_CHAT_ID, version: next.version, by: next.by } as any);
    } catch { /* fanout unavailable (unit tests) */ }
    return next;
  });
}

// ── Content cache ─────────────────────────────────────────────────────

function cachePath(id: string): string | null {
  if (!/^[0-9a-f]{1,8}$/.test(id)) return null;
  return path.join(docsDir(), `${id}.json`);
}

// Shows of the same document share a temporary file. Publish them in
// arrival order, while allowing unrelated documents to write concurrently.
const cacheWrites = new Map<string, Promise<void>>();

export async function docCacheWritesSettled(): Promise<void> {
  await Promise.all(cacheWrites.values());
}

/** Called by stream.pushEnvelope for every doc_show it fans out. */
export function cacheDocShow(env: any): void {
  if (!env || env.type !== 'doc_show' || typeof env.content !== 'string') return;
  if (env.capture_kind === 'live-call') return;   // calls are not documents
  const title = typeof env.title === 'string' && env.title ? env.title : 'Document';
  const id = docIdFor(typeof env.path === 'string' ? env.path : undefined, title);
  const file = cachePath(id);
  if (!file) return;
  const doc: CachedDoc = {
    id, title, content: env.content,
    format: typeof env.format === 'string' && env.format ? env.format : 'text',
    ...(typeof env.path === 'string' ? { path: env.path } : {}),
    ...(typeof env.chat_id === 'string' ? { chat_id: env.chat_id } : {}),
    ...(typeof env.source === 'string' ? { source: env.source } : {}),
    ...(typeof env.capture_id === 'string' ? { capture_id: env.capture_id } : {}),
    ...(typeof env.displayed_at === 'number' ? { displayed_at: env.displayed_at } : {}),
    ...(typeof env.started_at === 'number' ? { started_at: env.started_at } : {}),
    ...(typeof env.duration_ms === 'number' ? { duration_ms: env.duration_ms } : {}),
    ...(typeof env.artifact_id === 'string' && ARTIFACT_ID_RE.test(env.artifact_id)
      ? { artifact_id: env.artifact_id, ...(typeof env.chat_id === 'string' ? { artifact_chat_id: env.chat_id } : {}) } : {}),
  };
  const raw = JSON.stringify(doc);
  if (raw.length > MAX_CACHED_DOC_BYTES) return;
  const previous = cacheWrites.get(file) ?? Promise.resolve();
  const write = previous
    .then(() => fs.mkdir(path.dirname(file), { recursive: true }))
    .then(() => fs.writeFile(`${file}.tmp`, raw))
    .then(() => fs.rename(`${file}.tmp`, file))
    .then(() => { for (const cb of cacheListeners) { try { cb(doc); } catch { /* listener's problem */ } } })
    .catch((e) => console.warn(`[parley] doc cache write failed for ${id}: ${String((e as Error)?.message || e)}`));
  cacheWrites.set(file, write);
  void write.then(() => {
    if (cacheWrites.get(file) === write) cacheWrites.delete(file);
  });
}

export async function readCachedDoc(id: string): Promise<CachedDoc | null> {
  const file = cachePath(id);
  if (!file) return null;
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
}

// ── HTTP ──────────────────────────────────────────────────────────────

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readJson(req: IncomingMessage, maxBytes = 512 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > maxBytes) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/** Shelf entries with their jump-back target, per the agent's message
 *  store. When the store cannot be asked the entries go out as stored. */
export function withArtifactRefs<T extends ShelfDoc>(docs: T[], found: ArtifactLookup | null): T[] {
  if (!found) return docs;
  return docs.map((d) => {
    const ref = (d.captureId && found.captures[d.captureId]) || found.docs[d.id];
    const { artifactId: _a, artifactChatId: _c, ...rest } = d;
    return (ref ? { ...rest, artifactId: ref.artifact_id, artifactChatId: ref.chat_id } : rest) as T;
  });
}

/** Captures that are never documents: live calls (capture.ts
 *  liveCallCaptureIds). A call is recorded on the box and replayed from
 *  its card in the chat (a call player, not the documents drawer); it is
 *  never a tab, never in "Recently closed", never in search (owner, box
 *  round 1). Filtered at read time, so calls recorded before this rule
 *  disappear too without touching their data. capture.ts imports this
 *  module, so it is loaded lazily here (no cycle at start-up). */
async function hiddenCaptureIds(): Promise<Set<string>> {
  const { liveCallCaptureIds } = await import('./capture.ts');
  return liveCallCaptureIds();
}
export async function withoutHiddenCaptures<T extends { captureId?: string; capture_id?: string }>(rows: T[]): Promise<T[]> {
  if (!rows.some((r) => r.captureId || r.capture_id)) return rows;
  const hidden = await hiddenCaptureIds().catch(() => new Set<string>());
  if (!hidden.size) return rows;
  return rows.filter((r) => !hidden.has(r.captureId || r.capture_id || ''));
}

/** The open part of a shelf without live calls (read time). */
export async function withoutHiddenOpenDocs(s: ShelfState): Promise<ShelfState> {
  const kept = await withoutHiddenCaptures(Object.values(s.docs || {}));
  if (kept.length === Object.keys(s.docs || {}).length) return s;
  const docs = Object.fromEntries(kept.map((d) => [d.id, d]));
  return { ...s, docs, order: s.order.filter((id) => docs[id]) };
}

export async function handleShelfGet(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  const s = await withoutHiddenOpenDocs(await readShelf());
  const closed = await withoutHiddenCaptures(await pruneMissingClosed(s.closed));
  const all = [...Object.values(s.docs), ...closed];
  const found = all.length ? await lookupArtifacts({
    docIds: all.map((d) => d.id),
    captureIds: all.map((d) => d.captureId || '').filter(Boolean),
  }) : null;
  const docs = Object.fromEntries(withArtifactRefs(Object.values(s.docs), found).map((d) => [d.id, d]));
  sendJson(res, 200, { ...s, docs, closed: withArtifactRefs(closed, found) });
}

export async function handleShelfPut(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: any;
  try { body = await readJson(req); } catch (e) { return sendJson(res, 400, { error: 'bad_body', detail: String((e as Error)?.message || e) }); }
  if (!body || typeof body !== 'object') return sendJson(res, 400, { error: 'bad_body' });
  const next = await updateShelf(body);
  // The same view GET gives: the browser adopts this answer as the shelf,
  // closed list included (duplex #8).
  sendJson(res, 200, { ...(await withoutHiddenOpenDocs(next)), closed: await withoutHiddenCaptures(next.closed) });
}

export async function handleDocGet(_req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const doc = await readCachedDoc(id);
  // A live call's transcript cached before calls stopped being documents.
  if (!doc || !(await withoutHiddenCaptures([doc])).length) return sendJson(res, 404, { error: 'not_cached' });
  // The cached file remembers the card of the showing it was written
  // from; the store knows whether that is still the newest (or exists).
  const found = await lookupArtifacts({ docIds: [doc.id], captureIds: doc.capture_id ? [doc.capture_id] : [] });
  if (found) {
    const ref = (doc.capture_id && found.captures[doc.capture_id]) || found.docs[doc.id];
    delete doc.artifact_id;
    delete doc.artifact_chat_id;
    if (ref) { doc.artifact_id = ref.artifact_id; doc.artifact_chat_id = ref.chat_id; }
  }
  sendJson(res, 200, doc);
}
