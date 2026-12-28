/**
 * @fileoverview Canonical types for the projection model.
 *
 * The transcript is a PURE FUNCTION of
 * two non-overlapping sources of truth:
 *
 *   1. `state.db`        — durable rows from the backend plugin's
 *                          `/v1/conversations/{id}/items` response.
 *   2. `TurnBuffer`      — in-flight envelopes for the current turn,
 *                          surfaced as the `inflight: [...]` field on
 *                          the same response.
 *
 * No live SSE handler is allowed to mutate the DOM directly. Each
 * envelope updates the per-chat `ChatState`; a reconciler re-derives
 * the bubble list and brings the DOM in line. This collapses the
 * cobble of distributed state stores (renderedMessages.entries,
 * activityRow.rows, pendingStreamingKey, pendingBubblesByChat, chat
 * snapshot DOM-string, sessionCache.messagesCache, …) into one
 * canonical model. Bugs that fall out of races between those stores
 * (out-of-order bubbles on switch-back, residual activity rows on a
 * "New chat" rotation, clumps after pagination) become impossible by
 * construction — there is one source, one derivation, one render.
 */

/**
 * Per-chat canonical state. The reconciler's only input.
 *
 * Lifecycle:
 *   - Populated by `/v1/conversations/{id}/items` responses (resume,
 *     refresh, post-turn).
 *   - Mutated incrementally by SSE envelopes (user_message, tool_call,
 *     tool_result, reply_delta, reply_final, etc.) — the handlers ONLY
 *     touch ChatState. DOM is downstream.
 *   - Snapshot-able to IDB so a cold-load can hydrate before the first
 *     fetch lands (replacing chat.persist()'s DOM-string snapshot).
 */
/** "New" divider above the first message of a chat's unread run
 *  (2026-10-13, Slack-style). Fixed key; at most one per chat. */
export interface UnreadDividerSpec {
  kind: 'unreadDivider';
  key: 'unread-divider';
  timestamp: number;
}

export interface ChatState {
  liveCompletions?: Map<string, import('./liveCall.ts').LiveMeta>;
  speech?: import('./liveCall.ts').CallSpeech[];
  /** Durable rows from state.db. Time-ordered (oldest → newest). The
   *  shape comes straight from the plugin's items handler; consumers
   *  shouldn't assume any specific field set beyond what `BubbleSpec`
   *  inputs need. */
  durable: ConversationItem[];
  /** Start of the unread run (epoch ms) captured when the chat was
   *  opened unread, or set by "mark unread from here". The projection
   *  draws the "New" divider above the first row after it. Cleared when
   *  the user leaves the chat. */
  unreadFrom?: number | null;
  /** In-flight envelopes from TurnBuffer. Plugin emits these in the
   *  canonical order user_message → tool_call/result → reply_delta;
   *  this array preserves that order. */
  inflight: ParleyEnvelope[];
  /** Optimistic sends not yet acknowledged. The shell pre-mints a
   *  message_id, drops the row here, and waits for the matching
   *  `user_message` envelope to land in `inflight` (which dedups by
   *  message_id). On reply_final or timeout, the row clears. */
  pendingSends: PendingSend[];
  /** Latest `status` envelope for the chat (heartbeat text + arrival
   *  time). Cleared by a turn-ending reply_final. Optional so partial
   *  states in tests/fixtures stay valid. */
  turnStatus?: { text: string; at: number } | null;
  /** Server-authoritative "the agent is working on this chat right now",
   *  from the items endpoint's `turn_active` and refreshed by live
   *  envelopes. `false` suppresses every in-flight indicator regardless
   *  of what history looks like (an unanswered user row, an unfinished
   *  tool row) — those are circumstantial, this is the fact. `null` =
   *  unknown (older backend / not fetched yet): fall back to inference. */
  turnActive?: boolean | null;
  /** The backend brackets turns with turn_start/turn_end, so turnActive
   *  is fact, not inference — the projection stops guessing from open
   *  tool rows, heartbeats and unanswered sends. */
  turnLifecycle?: boolean;
  /** Background work is running for this chat (src/background/store.ts):
   *  presence only, so the projection — a pure function of ChatState — can
   *  place the live line; its content is patched in place from the store.
   *  Null/absent = none. */
  background?: { chatId: string } | null;
  /** turn_ids the gateway has started and not yet ended for this chat (live
   *  turn_start/turn_end envelopes). More than one while a follow-up
   *  drains inside a running turn. */
  activeTurns?: string[];
  /** Per-message processing marks keyed by the user bubble's id:
   *  👀 while the gateway processes it, then ✓ / ✗. From turn_start/turn_end
   *  live and the items page's `turn_acks` on resume. */
  turnAcks?: Record<string, TurnAck>;
  /** Lifecycle backend: own sends whose user_message echo has arrived but
   *  whose turn_start has not, by message id → the send's sentAt. The
   *  echo clears the pendingSend; this keeps "the agent has it, a turn is
   *  coming" on screen until turn_start / turn_end acks it (or a short
   *  window passes). */
  awaitingStart?: Record<string, number>;
  /** Most-recent pagination cursors from the items endpoint. Used by the
   *  load-earlier / load-later paths; not consumed by the projection
   *  itself. `firstId`/`hasMore` page OLDER (toward the head); `lastId`/
   *  `hasMoreNewer` page NEWER (toward the tail). `hasMoreNewer` is true
   *  only for a floating deep `around` window that hasn't yet been
   *  connected to the live tail; on a normal tail-anchored resume it's
   *  false (the loaded run already reaches the tail). */
  pagination: { firstId: number | null; hasMore: boolean; lastId: number | null; hasMoreNewer: boolean };
  /** Owner-scoped decorations (hardening phase 4): client-only rows
   *  that annotate the transcript without existing server-side —
   *  system lines ("New chat started", model-switch notes). Keyed +
   *  timestamped so the projection interleaves them and the reconciler
   *  owns their DOM (previously keyless DOM appends the reconciler had
   *  to tiptoe around). A separate bucket, untouched by durable /
   *  inflight mutations — the same "orthogonal markers" semantics the
   *  old DOM rows had, now per-chat and replay-safe. */
  decorations: Decoration[];
}

export type TurnAck = 'processing' | 'success' | 'failure' | 'cancelled';

export type Decoration = SystemDecoration | MemoDecoration;

export interface SystemDecoration {
  /** Stable reconcile key: `deco_${ts}_${rand}`. */
  key: string;
  kind: 'system';
  text: string;
  /** Wall-clock ms — sorts the row into the transcript. */
  timestamp: number;
}

/** A pending voice-memo card, addressed to the chat it was RECORDED
 *  in. The decoration declares existence + timeline position; the
 *  memo's data (blob, waveform, transcript, status) lives in the
 *  voiceMemos IDB store with an in-memory mirror in memoCard's rec
 *  registry, and playback state lives in the DOM node the reconciler
 *  preserves via keyed identity. */
export interface MemoDecoration {
  /** Stable reconcile key: `memo:${memoId}`. */
  key: string;
  kind: 'memo';
  memoId: string;
  timestamp: number;
}

export interface PendingSend {
  messageId: string;
  text: string;
  /** Source icon — voice / typed / sent. */
  source?: 'voice' | 'text' | 'sent';
  /** Wall-clock at send (ms). Sorts the bubble into the transcript
   *  alongside durable rows. */
  sentAt: number;
  /** Set when the send POST returned a non-2xx; surfaces the Retry
   *  affordance on the bubble. */
  failed?: boolean;
  /** Set when the send POST was accepted by the proxy (2xx) — the
   *  single-tick state of the delivery marks (2026-10-27). */
  accepted?: boolean;
  /** Attachments threaded through atomic-send (Q1). */
  attachments?: Array<{ dataUrl?: string; url?: string; mimeType: string; fileName?: string; size?: number }>;
}

/**
 * One row from the plugin's items endpoint. Lifted from the existing
 * ad-hoc shape — see `proxy/parley/upstream.ts` ConversationItem.
 */
export interface ConversationItem {
  live_ask?: import('./liveCall.ts').LiveMeta;
  item_id?: string;
  interrupted?: boolean;
  id: number | string;
  role: 'user' | 'assistant' | 'tool' | 'system' | 'notification' | 'gap';
  content: string;
  /** Parley wire-shape id (umsg_… / msg_…). Optional; older plugin
   *  rows or legacy adapters omit it and we fall back to `id`. */
  parley_id?: string;
  /** State.db extensions on assistant rows that issued tool calls. */
  tool_calls?: string;   // JSON array of {id, type:'function', function: {name, arguments}}
  tool_call_id?: string; // on role='tool' rows — links back to the call
  tool_name?: string;
  /** The proxy cut this tool row's content to a preview (2026-10-12);
   *  `contentBytes` is the full size. The full row is one fetch away at
   *  /sessions/<chat>/messages/<id>. */
  truncated?: boolean;
  contentBytes?: number;
  /** Notification discriminator (cron / reminder / approval). Surfaces
   *  the appropriate emoji + label in the projection. */
  kind?: string;
  job?: import('../notifications/job.ts').JobResult;
  /** Artifact card rows (role 'notification', kind 'artifact' —
   *  docs/ARTIFACTS.md): the document or meeting the card opens. */
  artifact?: ArtifactRef;
  /** Gap-marker metadata (role==='gap' only). Explicit boundary ids so
   *  the projection emits a stable GapBubbleSpec without depending on
   *  the row's array neighbours (durable is timestamp-sorted downstream,
   *  so array position is NOT a reliable boundary signal). `gap_after_id`
   *  is the NUMERIC cursor the load-gap handler fetches AFTER to shrink
   *  the gap from its older edge. */
  gap_older_id?: string | null;
  gap_newer_id?: string | null;
  gap_after_id?: number | null;
  /** Timestamp — unix seconds or ms (openclaw / openai-compat).
   *  Projection normalizes. */
  timestamp?: number;
  created_at?: number;
}

/** What an artifact card points at, as the messages API and the live
 *  envelopes carry it (docs/ARTIFACTS.md → "The row"). */
export interface ArtifactRef {
  doc_id: string;
  title: string;
  format: string;
  path?: string;
  /** 'capture' = a meeting transcript. */
  source?: string;
  capture_id?: string;
  /** Meetings only: recording, or the transcript is still being written. */
  live?: boolean;
  /** Live voice calls (docs/LIVE_VOICE.md §Recording): 'live-call', how
   *  long the call was, and whether the camera was recorded. */
  capture_kind?: 'live-call';
  duration_ms?: number;
  video?: boolean;
  text_only?: boolean;
}

/**
 * SSE-shape envelope — the proxy's contract union, imported type-only
 * (nothing from proxy/ reaches the bundle). The mirror that used to live
 * here drifted from the proxy's copy (2026-10-26 audit); there is one
 * definition now.
 */
import type { ParleyEnvelope } from '../../proxy/parley/contract/envelopes.ts';
export type { ParleyEnvelope };

/**
 * Output of the projection — the canonical bubble list. The reconciler
 * walks this and brings DOM into agreement.
 *
 * Every BubbleSpec carries a stable `key` that the reconciler uses to
 * preserve DOM identity across re-projections (so the user's text
 * selection, scroll position, copy-button state, etc. survive). The
 * key is `message_id` for plain bubbles, `turn:${ts}` for activity
 * rows that group a turn's tool calls.
 */
export type BubbleSpec =
  | UserBubbleSpec
  | AssistantBubbleSpec
  | NotificationBubbleSpec
  | ArtifactCardSpec
  | LiveLineSpec
  | ActivityRowSpec
  | GapBubbleSpec
  | SystemLineSpec
  | MemoCardSpec
  | TurnStatusSpec
  | BackgroundWorkSpec
  | UnreadDividerSpec;

/** Background work still running for this chat after its turn ended
 *  (src/background/). Ephemeral client state, never stored: one live line
 *  after the last transcript row, fixed key `turn:background`, gone when
 *  the units clear (the agent's own "Background task finished" row and
 *  follow-up turn take its place). */
export interface BackgroundWorkSpec {
  kind: 'bgWork';
  key: string;
  timestamp: number;
  /** The live line reads (and patches itself from) src/background/store.ts;
   *  the transcript only knows that it exists, so a progress update never
   *  re-projects or re-reconciles the transcript. */
  chatId: string;
}

/** "Agent is working" line pinned to the bottom of the transcript while a
 *  turn is in flight (live send not yet answered, an open activity row, or
 *  a fresh heartbeat). `text` is the human label ("Thinking", "Working ·
 *  3 min · iteration 4/60 · terminal"). Exactly one per chat, fixed key. */
export interface TurnStatusSpec {
  kind: 'turnStatus';
  key: string;
  timestamp: number;
  text: string;
}

/** A client-only system line ("New chat started", "Model: …"). Derived
 *  from ChatState.decorations — reconciler-owned DOM, unlike the legacy
 *  keyless `.line.system` appends it replaces (hardening phase 4). */
export interface SystemLineSpec {
  kind: 'systemLine';
  key: string;
  text: string;
  timestamp: number;
}

/** A pending voice-memo playback card. Derived from a MemoDecoration;
 *  the reconciler renders it once via memoCard's registry and then
 *  PRESERVES the node (update is a no-op) — waveform/status/transcript
 *  updates flow through the card's own DOM hooks, and playback state
 *  survives reconciles because the node does. */
export interface MemoCardSpec {
  kind: 'memoCard';
  key: string;
  memoId: string;
  timestamp: number;
}

/**
 * A discontinuity marker between two non-contiguous runs of durable
 * rows. Produced when a deep-drill window is spliced alongside the tail
 * (instead of replacing it), or when a merge can't prove two pages are
 * adjacent. Renders as an inline "…" placeholder the user can tap (or
 * scroll into) to load the missing range — making a true gap VISIBLE
 * and recoverable instead of a silent hole (the #223 / missing-user-
 * bubble class). When the range on either side becomes contiguous the
 * gap row is dropped.
 */
export interface GapBubbleSpec {
  kind: 'gap';
  /** Stable reconcile key: `gap:${olderId}:${newerId}`. */
  key: string;
  timestamp: number;
  /** Last id of the run ABOVE the gap (older side), or null at head. */
  olderId: string | null;
  /** First id of the run BELOW the gap (newer side), or null at tail. */
  newerId: string | null;
  /** Numeric cursor the load-gap handler fetches AFTER to shrink the gap
   *  from its older edge (loadLater(afterId)). Null when unknown. */
  afterId: number | null;
}

export interface UserBubbleSpec {
  live_ask?: import('./liveCall.ts').LiveMeta;
  kind: 'user';
  /** Who really sent this user-role turn when it was not the user:
   *  "parley" = an instruction Parley itself sent the agent (the meeting
   *  hand-off). Rendered as Parley's, collapsed, not as the user's bubble. */
  origin?: string;
  /** The agent's own label for a timeline event it wrote. */
  displayText?: string;
  /** Stable reconcile key. message_id from the user_message envelope
   *  or parley_id from a durable row. */
  key: string;
  text: string;
  /** Wall-clock; ms. */
  timestamp: number;
  /** `true` while the optimistic bubble is awaiting the server's
   *  user_message echo + reply_final ack. */
  pending?: boolean;
  /** `true` if the send POST returned an error. Surfaces Retry. */
  failed?: boolean;
  source?: 'voice' | 'text' | 'sent';
  /** Live echo carries dataUrl; a durable row carries url (user-upload lane). */
  attachments?: Array<{ dataUrl?: string; url?: string; mimeType: string; fileName?: string; size?: number }>;
  /** Where the message is (delivery marks, WhatsApp-style, 2026-10-27):
   *  `pending` = only on this device (POST in flight / queued offline),
   *  `sent` = accepted by Parley's proxy (one tick), `delivered` = the
   *  agent has it (its user_message echo / durable row: two ticks).
   *  `ack` then colours the ticks: processing/success = seen (blue),
   *  failure/cancelled = ✗. */
  delivery?: 'pending' | 'sent' | 'delivered';
  /** The agent's processing state for this message (turn_start/turn_end). */
  ack?: TurnAck;
  /** Set when the turn this message started ended as a failure or was
   *  stopped AND no reply followed — the inline "no reply" notice. */
  turnNotice?: 'failure' | 'cancelled';
  /** Captions for attachments the agent got in reduced form (a long PDF
   *  sent as text + some page images — parley_pdf_ingest, 2026-10-20). */
  notices?: string[];
}

export interface AssistantBubbleSpec {
  live_ask?: import('./liveCall.ts').LiveMeta;
  kind: 'assistant';
  /** Stable reconcile key. message_id (preferred), or
   *  pending:turn:${turnTs} for a turn we KNOW is in flight but
   *  hasn't emitted a reply_delta with a real id yet. */
  key: string;
  text: string;
  timestamp: number;
  /** `true` while the turn is in flight (no reply_final). Drives the
   *  .streaming class + thinking dots. */
  streaming?: boolean;
  /** Label beside the dots while `text` is still blank: "Thinking", or
   *  the parsed progress heartbeat ("Working · 3 min · iteration 4/60").
   *  Set on the pending-turn placeholder so the in-bubble indicator
   *  carries the same information the bottom-pinned status line would. */
  statusText?: string;
}

export interface NotificationBubbleSpec {
  kind: 'notification';
  key: string;
  text: string;
  timestamp: number;
  /** 'cron' / 'reminder' / etc. — emoji + label dispatch. */
  notificationKind: string;
  /** Approval cards (gateway 0.21.5+): the gated command and the reason,
   *  as the plugin's exec-approval hook put them on the envelope — the
   *  card prefers these over parsing the prompt text. */
  command?: string;
  reason?: string;
}

/** A document shown in the chat, or a meeting recorded in it, drawn as a
 *  card that opens the document (docs/ARTIFACTS.md). Not a message: it
 *  never anchors the "New" divider, never counts as the agent having
 *  spoken, and carries none of a bubble's actions. */
export interface ArtifactCardSpec {
  kind: 'artifact';
  /** The card's id (`art_…`, the row's parley_id) — `?around=` lands here. */
  key: string;
  timestamp: number;
  docId: string;
  title: string;
  format: string;
  path?: string;
  source?: string;
  captureId?: string;
  /** A meeting that is still recording / transcribing. */
  live: boolean;
  /** A live voice call's card (docs/LIVE_VOICE.md §Recording). */
  captureKind?: 'live-call';
  durationMs?: number;
  video?: boolean;
  text_only?: boolean;
}

/** One line said during a live voice call — the user's or the speech
 *  model's — kept in the chat as a Parley row (origin `live`). Rendered like a
 * message without participating in turn tracking. */
export interface LiveLineSpec {
  live_ask?: import('./liveCall.ts').LiveMeta;
  provisional?: boolean;
  interrupted?: boolean;
  kind: 'liveLine';
  verdict?: import('./liveCall.ts').LiveVerdict;
  key: string;
  timestamp: number;
  role: 'user' | 'assistant';
  text: string;
}

export interface ActivityRowSpec {
  kind: 'activityRow';
  liveAsk?: import('./liveCall.ts').LiveAsk;
  /** Stable reconcile key: `turn:${user_message_id || turn_started_at}`.
   *  All tool calls/results from the same turn collapse onto one row. */
  key: string;
  /** Anchor timestamp — the parent user_message's ts. Used to sort
   *  the row in the transcript. */
  timestamp: number;
  tools: ActivityTool[];
  /** `true` once the turn's reply_final has fired (or a subsequent
   *  user message has marked the turn complete). Drives the
   *  "running…" → "done" label transition. */
  complete: boolean;
}

export interface ActivityTool {
  callId: string;
  name: string;
  args: unknown;
  result?: unknown;
  durationMs?: number;
  /** `result` is the proxy's preview of a longer output; the full text
   *  is fetched when the row opens (toolOutput.ts). `rowId` is the
   *  durable row to fetch. */
  resultTruncated?: boolean;
  resultBytes?: number;
  rowId?: string | number;
}
