/**
 * @fileoverview Live artifact cards: the two envelopes that add, change,
 * move or withdraw a card between history pages (docs/ARTIFACTS.md →
 * "Live updates"). Both turn the envelope into the same store mutation —
 * `upsertArtifactCard` / `removeArtifactCard` — so the transcript never
 * refetches to draw a card. Callers drop ring replays before they get
 * here: a replayed showing is history, and history comes from the page.
 */
import { completeLiveAsk, insertLiveRows, removeArtifactCard, upsertArtifactCard } from './store.ts';
import type { ArtifactRef } from './types.ts';

/** A live meeting transcript's document title ends "(live)"; the card
 *  says so in its own words. */
const LIVE_SUFFIX = /\s*\(live\)\s*$/i;

/** `doc_show` carrying `artifact_id`. Returns what happened, for logs. */
export function noteDocShown(chatId: string, env: any): 'updated' | 'inserted' | 'ignored' {
  const artifactId = typeof env?.artifact_id === 'string' ? env.artifact_id : '';
  if (!chatId || !artifactId) return 'ignored';
  const meeting = env.source === 'capture';
  const rawTitle = typeof env.title === 'string' && env.title ? env.title : 'Document';
  const artifact: ArtifactRef = {
    doc_id: typeof env.doc_id === 'string' ? env.doc_id : '',
    title: meeting ? rawTitle.replace(LIVE_SUFFIX, '') : rawTitle,
    format: typeof env.format === 'string' && env.format ? env.format : 'text',
    ...(typeof env.path === 'string' && env.path ? { path: env.path } : {}),
    ...(typeof env.source === 'string' && env.source ? { source: env.source } : {}),
    ...(typeof env.capture_id === 'string' && env.capture_id ? { capture_id: env.capture_id } : {}),
    ...(typeof env.live === 'boolean' ? { live: env.live } : {}),
    ...(env.capture_kind === 'live-call' ? {
      capture_kind: 'live-call' as const,
      ...(typeof env.duration_ms === 'number' ? { duration_ms: env.duration_ms } : {}),
      ...(typeof env.frame_count === 'number' ? { video: env.frame_count > 0 } : {}),
    } : {}),
  };
  // A meeting's card sits where the recording started; a document's where
  // it was shown.
  const timestampMs = meeting && typeof env.started_at === 'number' ? env.started_at
    : typeof env.displayed_at === 'number' ? env.displayed_at : Date.now();
  return upsertArtifactCard(chatId, { artifactId, timestampMs, artifact }, { insert: env.artifact_new === true });
}

/** `live_rows`: lines said during a live voice call, appended to the chat
 *  as Parley's own rows (origin `live`). Returns how many were drawn. */
export function noteLiveRows(chatId: string, env: any): number {
  if (env?.completion?.version === 1) completeLiveAsk(chatId, env.completion);
  const rows = Array.isArray(env?.rows) ? env.rows : [];
  const items = rows
    .filter((r: any) => r && typeof r.parley_id === 'string' && (r.role === 'user' || r.role === 'assistant')
      && typeof r.content === 'string')
    .map((r: any) => ({
      id: Math.round((Number(r.created_at) || Date.now() / 1000) * 1000),
      role: r.role,
      kind: 'live',
      origin: 'live',
      parley_id: r.parley_id, item_id: r.item_id, interrupted: r.interrupted, live_ask: r.live_ask,
      content: r.content,
      timestamp: Number(r.created_at) || Date.now() / 1000,
    }));
  return chatId && items.length ? insertLiveRows(chatId, items as any) : 0;
}

/** `capture_changed` with `kind: 'artifact'`: a meeting's card was
 *  created, updated, moved to another chat, removed or restored. */
export function noteCaptureArtifact(chatId: string, env: any): void {
  const artifactId = typeof env?.artifact_id === 'string' ? env.artifact_id : '';
  const cause = typeof env?.artifact_cause === 'string' ? env.artifact_cause : '';
  if (!chatId || !artifactId || !cause) return;
  if (cause === 'removed') { removeArtifactCard(chatId, artifactId); return; }
  const cap = env.capture && typeof env.capture === 'object' ? env.capture : {};
  if (cause === 'moved') {
    const from = typeof env.previous_chat_id === 'string' ? env.previous_chat_id : '';
    if (from && from !== chatId) removeArtifactCard(from, artifactId);
  }
  const status = typeof cap.status === 'string' ? cap.status : '';
  const artifact: ArtifactRef = {
    // The envelope names the meeting, not its transcript document; the
    // card opens by capture id. An existing row keeps the doc id it has.
    ...(typeof cap.doc_id === 'string' && cap.doc_id ? { doc_id: cap.doc_id } : {}),
    title: typeof cap.title === 'string' && cap.title ? cap.title.replace(LIVE_SUFFIX, '') : 'Meeting',
    format: 'markdown',
    source: 'capture',
    ...(typeof cap.id === 'string' && cap.id ? { capture_id: cap.id } : {}),
    live: status === 'recording' || status === 'transcribing',
    ...(cap.kind === 'live-call' ? {
      capture_kind: 'live-call',
      ...(typeof cap.duration_ms === 'number' ? { duration_ms: cap.duration_ms } : {}),
      ...(cap.text_only ? { text_only: true } : {}),
      video: (Number(cap.frame_count) || 0) > 0,
    } : {}),
  } as ArtifactRef;
  const timestampMs = typeof cap.started_at === 'number' && cap.started_at > 0 ? cap.started_at : Date.now();
  upsertArtifactCard(chatId, { artifactId, timestampMs, artifact }, { insert: cause !== 'updated' });
}
