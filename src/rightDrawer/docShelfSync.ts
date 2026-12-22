// Docs shelf sync — keep the OPEN SET and TAB ORDER of the Docs panel
// the same on every device (2026-10-24). Field: "it confuses me to have
// different write panel documents and meetings open between my laptop
// and CAP, and having them synchronized would be useful … any new
// document that gets opened on one device will get opened by the other,
// ideally in the background, or at least when the user is in the UI."
//
// Shape (proxy/parley/docShelf.ts owns the record):
//   outbound — any local shelf change (open/close/reorder) → debounced
//              PUT /api/parley/docs/shelf with this device's metadata view
//              and the version it last saw (base_version);
//   inbound  — a `doc_shelf_changed` envelope from another device, boot,
//              and every return to the foreground → GET the shelf; open
//              what is missing here (content from the proxy's doc_show
//              cache, or the capture transcript endpoint), close what the
//              shelf no longer lists, apply the order.
// The ACTIVE doc is per device: reading different pages is normal.
// Echo guard: applying inbound suppresses outbound, and a PUT answers with
// the version it produced so our own change never round-trips as foreign.

import { apiUrl } from '../apiBase.ts';
import { log } from '../util/log.ts';
import {
  listDocs, tabOrderDocs, setDoc, removeDoc, setTabOrder, snapshotDocs, type DocState,
  closedDocs, setClosedDocs, type ClosedDocMeta, setDocArtifact, selectDoc, docIdFor,
} from './docStore.ts';
import { planInbound } from './docShelfMerge.ts';
import { ensureDeviceId as sharedDeviceId } from '../util/deviceId.ts';

/** Ids this device has SEEN on the shared shelf (last applied or last
 *  pushed). Merge-not-intersect (2026-10-24): only a doc the shelf knew
 *  and then dropped is closed here; a doc the shelf never knew is ours to
 *  contribute. Persisted so a reload keeps the knowledge; lost knowledge
 *  degrades to a pure merge, never to closes. */
const KNOWN_KEY = 'parley.docShelf.known';
const DEBOUNCE_MS = 1500;
let knownRemoteIds: Set<string> = new Set();
function loadKnown(): void {
  try { knownRemoteIds = new Set(JSON.parse(localStorage.getItem(KNOWN_KEY) || '[]')); } catch { knownRemoteIds = new Set(); }
}
function saveKnown(ids: Iterable<string>): void {
  knownRemoteIds = new Set(ids);
  try { localStorage.setItem(KNOWN_KEY, JSON.stringify(Array.from(knownRemoteIds))); } catch { /* storage unavailable */ }
}

let deviceId = '';
let lastSeenVersion = 0;
let applying = false;
let pushTimer: number | null = null;
let pulling: Promise<void> | null = null;
let wired = false;
/** True once an inbound reconcile has run — before that a local change
 *  could be a stale hydrate racing the server; we pull first. */
let primed = false;

function ensureDeviceId(): string {
  // Shared with draftSync: one id per browser profile (util/deviceId.ts).
  deviceId = sharedDeviceId();
  return deviceId;
}

function shelfView(): { order: string[]; docs: Record<string, any> } {
  const docs: Record<string, any> = {};
  for (const d of listDocs()) {
    docs[d.id] = {
      id: d.id, title: d.title, path: d.path, format: d.format,
      source: d.source, captureId: d.captureId, chatId: d.chatId, updatedAt: d.updatedAt,
    };
  }
  return { order: tabOrderDocs().map((d) => d.id), docs };
}

async function push(): Promise<void> {
  pushTimer = null;
  if (applying) return;
  try {
    const res = await fetch(apiUrl('/api/parley/docs/shelf'), {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ base_version: lastSeenVersion, by: ensureDeviceId(), ...shelfView() }),
    });
    if (!res.ok) { log(`[doc-shelf] push answered ${res.status}`); return; }
    const next = await res.json().catch(() => null);
    if (next && typeof next.version === 'number') {
      lastSeenVersion = next.version;
      saveKnown(Object.keys(next.docs || {}));
      // A merge against a concurrent writer may have added docs we lack;
      // apply the answer so both devices converge without another hop.
      if (next.by === deviceId) await applyRemote(next);
      else setClosedDocs(Array.isArray(next.closed) ? next.closed : []);
    }
  } catch (e) {
    log(`[doc-shelf] push failed: ${String((e as Error)?.message || e)}`);
  }
}

function schedulePush(): void {
  if (applying || !primed) return;
  if (pushTimer != null) window.clearTimeout(pushTimer);
  pushTimer = window.setTimeout(() => { void push(); }, DEBOUNCE_MS);
}

async function fetchContent(meta: any): Promise<Parameters<typeof setDoc>[0] | null> {
  // Agent-pushed docs: the proxy cached the doc_show payload by id.
  try {
    // (No id: a meeting known only by its capture — the fallback below.)
    const res = meta.id ? await fetch(apiUrl(`/api/parley/docs/${encodeURIComponent(meta.id)}`)) : null;
    if (res && res.ok) {
      const d = await res.json();
      if (typeof d?.content === 'string') {
        return {
          title: d.title || meta.title || 'Document', content: d.content, format: d.format || meta.format || 'text',
          path: typeof d.path === 'string' ? d.path : meta.path, chatId: d.chat_id || meta.chatId,
          source: d.source || meta.source, captureId: d.capture_id || meta.captureId,
          displayedAt: typeof d.displayed_at === 'number' ? d.displayed_at : undefined,
          startedAt: typeof d.started_at === 'number' ? d.started_at : undefined,
          durationMs: typeof d.duration_ms === 'number' ? d.duration_ms : undefined,
          ...(typeof d.artifact_id === 'string' && d.artifact_id
            ? { artifactId: d.artifact_id, artifactChatId: typeof d.artifact_chat_id === 'string' ? d.artifact_chat_id : (d.chat_id || meta.chatId) }
            : {}),
        };
      }
    }
  } catch { /* fall through */ }
  // Meeting transcripts: rebuilt from the capture itself.
  if (meta.captureId) {
    try {
      const res = await fetch(apiUrl(`/api/parley/captures/${encodeURIComponent(meta.captureId)}/transcript`));
      if (res.ok) {
        const d = await res.json();
        if (typeof d?.content === 'string') {
          return {
            title: meta.title || d.title || 'Meeting', content: d.content,
            format: typeof d.format === 'string' && d.format ? d.format : 'markdown',
            path: typeof d.path === 'string' ? d.path : meta.path, chatId: typeof d.chat_id === 'string' ? d.chat_id : meta.chatId,
            source: 'capture', captureId: meta.captureId,
            startedAt: typeof d.started_at === 'number' ? d.started_at : undefined,
            durationMs: typeof d.duration_ms === 'number' ? d.duration_ms : undefined,
          };
        }
      }
    } catch { /* unavailable — leave it to the next pull */ }
  }
  return null;
}

async function applyRemote(remote: any): Promise<void> {
  if (!remote || typeof remote.version !== 'number') return;
  const remoteDocs: Record<string, any> = remote.docs && typeof remote.docs === 'object' ? remote.docs : {};
  const remoteOrder: string[] = Array.isArray(remote.order) ? remote.order.filter((x: any) => typeof x === 'string') : [];
  const localById = new Map<string, DocState>(listDocs().map((d) => [d.id, d]));
  const remoteIds = new Set<string>([...remoteOrder, ...Object.keys(remoteDocs)]);
  // MERGE, never intersect: open what the shelf has, close only what the
  // shelf KNEW and dropped, keep (and later push) what it never knew.
  const plan = planInbound(localById.keys(), remoteIds, knownRemoteIds);
  applying = true;
  try {
    for (const id of remoteOrder) {
      if (!plan.toOpen.includes(id)) continue;
      const meta = remoteDocs[id];
      if (!meta) continue;
      const payload = await fetchContent(meta);
      if (!payload) { log(`[doc-shelf] no content for ${id} (${meta.title}) — will retry on the next pull`); continue; }
      setDoc(payload, { autoOpen: false, silent: true });
    }
    if (plan.toClose.length) {
      // Offer Undo for closes that arrived from ANOTHER device too (field
      // 2026-10-26: "closed a doc and didn't see an undo" while two
      // devices were in use). The doc panel listens and restores from
      // this snapshot; the restore is then contributed back to the shelf.
      const snapshot = snapshotDocs();
      const titles = plan.toClose.map((id) => localById.get(id)?.title || id);
      for (const id of plan.toClose) removeDoc(id);
      try { window.dispatchEvent(new CustomEvent('parley:doc-shelf-closed', { detail: { snapshot, titles } })); } catch { /* non-browser */ }
    }
    if (plan.toContribute.length) {
      log(`[doc-shelf] keeping ${plan.toContribute.length} doc(s) the shelf never knew — contributing them`);
    }
    const have = new Set(listDocs().map((d) => d.id));
    // Shelf order first, then anything we are contributing, in our order.
    const order = [...remoteOrder.filter((id) => have.has(id)), ...tabOrderDocs().map((d) => d.id).filter((id) => have.has(id) && !remoteIds.has(id))];
    if (order.length) setTabOrder(order);
    lastSeenVersion = Math.max(lastSeenVersion, remote.version);
    saveKnown(remoteIds);
    setClosedDocs(Array.isArray(remote.closed) ? remote.closed : []);
    // Each entry's most recent transcript card, for "Open chat".
    for (const [id, meta] of Object.entries(remoteDocs)) {
      if (meta && typeof meta.artifactId === 'string') setDocArtifact(id, meta.artifactId, typeof meta.artifactChatId === 'string' ? meta.artifactChatId : meta.chatId);
    }
  } finally {
    applying = false;
  }
}

async function pull(reason: string): Promise<void> {
  if (pulling) return pulling;
  pulling = (async () => {
    try {
      const res = await fetch(apiUrl('/api/parley/docs/shelf'));
      if (!res.ok) return;
      const remote = await res.json();
      const first = !primed;
      primed = true;
      if (remote.version === 0 && first) {
        // No shelf on the server yet: ours becomes it.
        if (listDocs().length) schedulePush();
        return;
      }
      if (remote.version !== lastSeenVersion || first) {
        const before = JSON.stringify(shelfView());
        await applyRemote(remote);
        // Anything we hold that the server lacks (first boot after the
        // feature shipped, or a push that never landed) goes up now.
        const after = shelfView();
        const missingUp = Object.keys(after.docs).some((id) => !remote.docs?.[id]);
        if (missingUp || (first && JSON.stringify(after) !== before)) schedulePush();
      }
      log(`[doc-shelf] pulled v${remote.version} (${reason})`);
    } catch (e) {
      log(`[doc-shelf] pull failed (${reason}): ${String((e as Error)?.message || e)}`);
    } finally {
      pulling = null;
    }
  })();
  return pulling;
}

/** Wire once at boot, after hydrateDocs(). */
export function initDocShelfSync(): void {
  if (wired) return;
  wired = true;
  if (typeof window === 'undefined') return;
  ensureDeviceId();
  loadKnown();
  window.addEventListener('parley:doc-changed', () => { schedulePush(); });
  window.addEventListener('parley:doc-shelf-changed', (ev) => {
    const by = (ev as CustomEvent).detail?.by;
    if (by && by === deviceId) return;      // our own write echoing back
    void pull('envelope');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void pull('resume');
  });
  void pull('boot');
}

/** Test seams. */
export function __docShelfSyncState(): { deviceId: string; lastSeenVersion: number; primed: boolean } {
  return { deviceId, lastSeenVersion, primed };
}
export function __pullDocShelfForTest(): Promise<void> { return pull('test'); }

/** Put a recently closed entry back on the shelf (2026-11-07): content
 *  from the proxy's doc cache (or the capture API), opened in the
 *  reader. The push that follows drops it from the proxy's closed list;
 *  the local mirror drops it at once so the row does not linger. */
export async function reopenClosedDoc(meta: ClosedDocMeta): Promise<boolean> {
  const payload = await fetchContent(meta);
  if (!payload) { log(`[doc-shelf] reopen: no content for ${meta.id} (${meta.title})`); return false; }
  setClosedDocs(closedDocs().filter((c) => c.id !== meta.id));
  setDoc(payload, { autoOpen: true });
  return true;
}

/** What a transcript card (or anything else holding a document's shelf
 *  identity) needs to put that document in the reader. */
export interface DocRef {
  docId?: string;
  title: string;
  format?: string;
  path?: string;
  source?: string;
  captureId?: string;
  chatId?: string;
  /** The card that was clicked, when one was — remembered on the doc so
   *  "Open chat" comes back to it. */
  artifactId?: string;
}

/** Open a document by reference, the way the shelf does on another
 *  device: already on the shelf → make it the reader's doc; otherwise
 *  fetch its cached content (GET /docs/{id}, or the capture's transcript)
 *  and shelve it. Resolves to the shelf id, `selected` when nothing had
 *  to be fetched, or null when there is no content to show. */
export async function openDocByRef(ref: DocRef): Promise<{ id: string; selected: boolean } | null> {
  const local = listDocs().find((d) =>
    (!!ref.docId && d.id === ref.docId) || (!!ref.captureId && d.captureId === ref.captureId));
  if (local) {
    selectDoc(local.id);
    if (ref.artifactId) setDocArtifact(local.id, ref.artifactId, ref.chatId);
    return { id: local.id, selected: true };
  }
  const now = Date.now();
  const payload = await fetchContent({
    id: ref.docId || '', title: ref.title, path: ref.path, format: ref.format || 'text',
    source: ref.source, captureId: ref.captureId, chatId: ref.chatId, updatedAt: now, closedAt: now,
  });
  if (!payload) { log(`[doc-shelf] open: no content for ${ref.docId || ref.captureId} (${ref.title})`); return null; }
  if (ref.docId) setClosedDocs(closedDocs().filter((c) => c.id !== ref.docId));
  setDoc({ ...payload, ...(ref.artifactId ? { artifactId: ref.artifactId, artifactChatId: ref.chatId ?? payload.chatId } : {}) }, { autoOpen: true });
  return { id: docIdFor(payload.path, payload.title || 'Document'), selected: false };
}

/** Where a shelf doc's most recent card is, asked fresh (the card may
 *  have moved, gone, or a newer showing may exist). The server's answer
 *  wins, including "no card"; what the doc was last told is used only
 *  when the server could not be asked. Bounded: a slow proxy must not
 *  stall "Open chat". */
export async function resolveDocArtifact(doc: DocState, timeoutMs = 1500): Promise<{ chatId: string; artifactId: string } | null> {
  type Ref = { chatId: string; artifactId: string };
  /** undefined = could not ask; null = asked, no card. */
  const ask = async (url: string, pick: (d: any) => { chatId?: unknown; artifactId?: unknown }): Promise<Ref | null | undefined> => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(apiUrl(url), { signal: ctl.signal });
      if (!res.ok) return undefined;
      const got = pick(await res.json());
      return typeof got.artifactId === 'string' && got.artifactId && typeof got.chatId === 'string' && got.chatId
        ? { chatId: got.chatId, artifactId: got.artifactId } : null;
    } catch { return undefined; } finally { clearTimeout(t); }
  };
  let fresh = await ask(`/api/parley/docs/${encodeURIComponent(doc.id)}`,
    (d) => ({ artifactId: d?.artifact_id, chatId: d?.artifact_chat_id }));
  if (fresh === undefined && doc.captureId) {
    fresh = await ask(`/api/parley/captures/${encodeURIComponent(doc.captureId)}`, (d) => {
      const c = d?.capture && typeof d.capture === 'object' ? d.capture : d;
      return { artifactId: c?.artifact_id, chatId: c?.linked_chat };
    });
  }
  if (fresh) { setDocArtifact(doc.id, fresh.artifactId, fresh.chatId); return fresh; }
  if (fresh === null) return null;
  return doc.artifactId && (doc.artifactChatId || doc.chatId)
    ? { chatId: (doc.artifactChatId || doc.chatId)!, artifactId: doc.artifactId } : null;
}
