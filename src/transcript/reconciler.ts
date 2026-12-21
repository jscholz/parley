/**
 * @fileoverview Crack A — DOM reconciler. Walks a BubbleSpec[] and
 * brings the transcript element's children into agreement.
 *
 * Reconciliation contract:
 *   - Each transcript child carries `data-key` (the BubbleSpec.key).
 *   - For each spec in order:
 *       - If a child with that key exists, update it in place AND
 *         move it to the right ordinal position.
 *       - Else, create a fresh node, stamp `data-key`, insert at the
 *         right position.
 *   - After the walk, remove any children whose key wasn't visited.
 *
 * Bubble creation delegates to `chat.addLine` for user/assistant
 * bubbles (so we inherit speaker labels, copy/pin/play/fold buttons,
 * attachments). Activity rows are rendered locally — the legacy
 * activityRow.ts is being deleted.
 *
 * Updates are done in place via DOM manipulation: `.text` span content,
 * `.streaming` / `.pending` classes, `data-text` mirror for replyPlayer.
 * The reconciler never recreates a bubble whose key is already in DOM,
 * so text selection / scroll position / copy-button confirmation states
 * survive.
 */

import * as chat from '../chat.ts';
import { formatRelative } from '../util/relativeTime.ts';
import { miniMarkdown, renderAgentReply, renderUserText, linkifyCaptureDocs } from '../util/markdown.ts';
import { escapeHtml } from '../util/dom.ts';
import * as settings from '../settings.ts';
import { getAgentLabel } from '../config.ts';
import { applyBubbleState as applyReplyPlayerState } from '../audio/turn-based/replyPlayer.ts';
import { rehydrateCards, ensureHistoricalCards } from '../cards/attach.ts';
import * as memoCardMod from '../memoCard.ts';
import * as activityStore from '../notifications/activityStore.ts';
import { ensureFullToolOutput, fetchFailed, fmtBytes, viewedChatForToolOutput } from './toolOutput.ts';
import { approvalFromEnvelope } from '../notifications/approvalText.ts';
import {
  APPROVAL_ACTION_LABELS, APPROVAL_RESOLUTION_LABELS, sendApprovalAction,
} from '../notifications/approvalActions.ts';
import { callCardSubtitle, type LiveAsk, liveAskSummary } from './liveCall.ts';
import type { ArtifactCardSpec, LiveLineSpec, TurnStatusSpec, ActivityRowSpec, ActivityTool, AssistantBubbleSpec, BubbleSpec, GapBubbleSpec, MemoCardSpec, NotificationBubbleSpec, SystemLineSpec, UserBubbleSpec } from './types.ts';

const KEY_ATTR = 'data-key';

/** Options for reconcile().
 *
 *  `batchBubbles`: pass true to suppress chat.addLine's per-bubble
 *  autoScroll + persist side effects. Used by the virtualizer's
 *  renderWindow callback — under virt the window shifts during
 *  touch-scroll, each new bubble's autoScroll would re-check pinned
 *  and snap the page back. Default path (reconcile called directly
 *  on #transcript from streaming/durable updates) leaves this false
 *  to preserve the per-bubble follow-along. */
export interface ReconcileOpts {
  batchBubbles?: boolean;
}

export function reconcile(transcriptEl: HTMLElement, specs: BubbleSpec[], opts: ReconcileOpts = {}): void {
  const batchBubbles = !!opts.batchBubbles;
  // Snapshot existing keyed children up-front so the move/insert pass
  // can find them in O(1). Children WITHOUT `data-key` are stale —
  // they come from a pre-Crack-A `chat.restoreSnapshot()` DOM-string
  // restore (old wire shape, no data-key attribute) or from any
  // legacy code path that bypassed the reconciler. The reconciler
  // is now the sole owner of transcript content; wipe them so they
  // don't ghost alongside the projection output.
  //
  // ── TRANSCRIPT OWNERSHIP CONTRACT (hardening phase 4/5) ───────────
  // Every child of #transcript is one of exactly three things:
  //   1. MODEL-OWNED (has data-key): created/updated/removed by this
  //      reconciler from BubbleSpecs — bubbles, activity rows, gaps,
  //      notifications, and (since phase 4) system-line decorations.
  //   2. OWNER-SCOPED:
  //      2a. ISLANDS (`data-island` attribute): surfaces whose interior
  //          state cannot round-trip through spec-driven re-render —
  //          the draft block's contentEditable cursor/IME state. The
  //          reconciler PRESERVES them by declaration (position kept
  //          relative to the timeline, like system markers). This is
  //          the uncontrolled-component pattern: declare the boundary,
  //          don't own the interior. Pinned by smoke
  //          draft-island-survives-reconcile.
  //      2b. Self-healing keyless leftovers: the boot HTML-snapshot
  //          restore. Wiped as stale by the next reconcile BY DESIGN —
  //          it's a pre-pipeline boot paint replaced by the first real
  //          render.
  //   3. LEGACY keyless `.line.system` rows — preserved by the
  //      exception below. Post-phase-4 these can only come from a boot
  //      HTML-snapshot restore (addSystemLine now writes keyed
  //      decorations); the new-chat handler sweeps them
  //      (`.line.system:not([data-key])`) so they can't stack over a
  //      fresh chat.
  // Anything else appended to #transcript will be wiped on the next
  // reconcile — that's the contract, not a bug.
  //
  // EXCEPTION (case 3 above): keyless `.line.system` rows are orthogonal
  // markers — appended directly to #transcript by the boot-snapshot
  // restore and lack a data-key, but shouldn't be removed when
  // a sibling bubble reconciles. chat.clear() still wipes them on chat
  // switch via innerHTML='', so they don't leak between chats. NOTE:
  // notification bubbles ALSO carry class `system` (plus `notification`)
  // but ARE owned by the projection — they have a data-key — so they
  // continue through the normal existing/stale path. Field bug
  // 2026-05-24: smoke `slash-commands` flagged the regression where a
  // keyless system line landed in DOM and was immediately stripped by
  // the next reconcile triggered by an optimistic pending-send upsert.
  const existing = new Map<string, HTMLElement>();
  const stale: HTMLElement[] = [];
  for (const child of Array.from(transcriptEl.children) as HTMLElement[]) {
    const key = child.getAttribute(KEY_ATTR);
    if (key) {
      existing.set(key, child);
    } else if (!child.classList.contains('system') && !child.hasAttribute('data-island')) {
      stale.push(child);
    }
    // Keyless `.line.system` rows and declared islands fall through —
    // neither tracked nor removed (contract case 2a/3 above).
  }
  for (const el of stale) el.remove();

  const visited = new Set<string>();

  // Keyless `.line.system` rows ("New chat started", context-reset /
  // model-switch delimiters) are timeline markers the projection doesn't
  // own — they have no data-key and aren't in `specs`. They must keep
  // their DOM position relative to the surrounding messages.
  const isKeylessSystemRow = (n: ChildNode | null): boolean =>
    !!n && n instanceof HTMLElement
    && !n.getAttribute(KEY_ATTR)
    && (n.classList.contains('system') || n.hasAttribute('data-island'));

  // Position spec elements in spec order using a DOM cursor that SKIPS
  // keyless system rows. The previous implementation positioned spec[i]
  // at `children[i]`, which counted a system marker as occupying a slot —
  // so each appended message did insertBefore(msg, marker) and the marker
  // sank one row per message ("New chat started"
  // started at the top of a fresh chat and got pushed to the bottom as
  // the conversation grew). Anchoring to the spec subsequence instead
  // leaves markers pinned to their place in the timeline.
  let cursor: ChildNode | null = transcriptEl.firstChild;
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    visited.add(spec.key);

    let el = existing.get(spec.key);
    if (!el) {
      el = createForSpec(spec, batchBubbles);
      if (!el) continue;
      el.setAttribute(KEY_ATTR, spec.key);
    } else {
      updateForSpec(el, spec);
    }

    // Date stamping: show the short date sub-line under the time on EVERY
    // bubble. chat.addLine's create path stamps `.line-ts` with a plain
    // HH:MM string; updateTimestamp rebuilds it into the time/date sub-span
    // stack. The reconcile loop only runs updateForSpec on EXISTING
    // elements, so re-stamp freshly created bubbles here to guarantee the
    // date sub-line exists before we make it visible.
    const ts = bubbleTimestamp(spec);
    if (ts != null) {
      updateTimestamp(el, ts);
      setTimestampDateVisible(el, true);
    }

    // Advance the cursor past any marker rows so a message is placed
    // around (not on top of) them.
    while (cursor && isKeylessSystemRow(cursor)) cursor = cursor.nextSibling;
    if (cursor === el) {
      // Already in the right place; step over it.
      cursor = el.nextSibling;
    } else {
      transcriptEl.insertBefore(el, cursor);
      // el now sits immediately before `cursor`; the next spec belongs
      // after el, i.e. still before `cursor` — leave cursor as-is.
    }
  }

  // Remove anything that didn't appear in specs.
  for (const [key, el] of existing) {
    if (!visited.has(key)) el.remove();
  }
}

// ── create ─────────────────────────────────────────────────────────────

function createForSpec(spec: BubbleSpec, batch: boolean): HTMLElement | null {
  switch (spec.kind) {
    case 'user':       return createUser(spec, batch);
    case 'assistant':  return createAssistant(spec, batch);
    case 'notification': return createNotification(spec, batch);
    case 'artifact':   return createArtifactCard(spec);
    case 'liveLine':   return createLiveLine(spec);
    case 'activityRow': return createActivityRow(spec);
    case 'gap':        return createGap(spec);
    case 'systemLine': return createSystemLine(spec);
    case 'memoCard':   return createMemoCard(spec);
    case 'turnStatus': return createTurnStatus(spec);
    case 'unreadDivider': return createUnreadDivider();
  }
}

// ── Artifact card (docs/ARTIFACTS.md) ──────────────────────────────────
// A document shown in the chat, or a meeting recorded in it: a raised
// card — icon tile, title, one quiet line saying what it is, chevron —
// that opens the document in the right drawer. Same anatomy as the
// native app's ArtifactCard. Not a `.line`: carets, pins, "mark unread
// from here", play, fork and ↑/↓ message navigation all skip it. The
// click is delegated (pins/drawer.ts) and reads the row's dataset, so a
// card restored from the boot HTML snapshot opens too.

const ARTIFACT_ICON_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
const ARTIFACT_ICONS: Record<string, string> = {
  meeting: `${ARTIFACT_ICON_OPEN}<path d="M4 10v4M8 6.5v11M12 3.5v17M16 7.5v9M20 10.5v3"/></svg>`,
  call: `${ARTIFACT_ICON_OPEN}<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg>`,
  html: `${ARTIFACT_ICON_OPEN}<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.9 5.2 3.9 8.5s-1.3 6.1-3.9 8.5c-2.6-2.4-3.9-5.2-3.9-8.5S9.4 5.9 12 3.5z"/></svg>`,
  doc: `${ARTIFACT_ICON_OPEN}<path d="M7 3.5h7l4 4v13H7z"/><path d="M14 3.5v4h4M9.8 12h5.4M9.8 15.5h5.4"/></svg>`,
};
const ARTIFACT_CHEVRON = '<svg class="artifact-card-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>';

/** What the card is and the line under its title. An unknown future
 *  `format` is a generic document. Exported for the unit test. */
export function artifactCardLabel(spec: Pick<ArtifactCardSpec, 'source' | 'captureId' | 'format' | 'live' | 'captureKind' | 'durationMs' | 'video' | 'text_only'>): { icon: 'meeting' | 'call' | 'html' | 'doc'; subtitle: string } {
  if (spec.captureKind === 'live-call') return { icon: 'call', subtitle: callCardSubtitle(spec) };
  if (spec.source === 'capture' || spec.captureId) {
    return { icon: 'meeting', subtitle: spec.live ? 'Meeting · recording…' : 'Meeting transcript' };
  }
  if (spec.format === 'html') return { icon: 'html', subtitle: 'Web page' };
  if (spec.format === 'text') return { icon: 'doc', subtitle: 'Text' };
  return { icon: 'doc', subtitle: 'Document' };
}

function createArtifactCard(spec: ArtifactCardSpec): HTMLElement {
  const row = document.createElement('div');
  row.className = 'artifact-row';
  applyArtifactCard(row, spec);
  return row;
}

/** Create and update are one function: it rebuilds nothing that is
 *  already right, and repairs a row that came from the HTML snapshot. */
function applyArtifactCard(row: HTMLElement, spec: ArtifactCardSpec): void {
  const { icon, subtitle } = artifactCardLabel(spec);
  const meeting = icon === 'meeting';
  const live = meeting && spec.live;
  const call = icon === 'call';
  let card = row.querySelector(':scope > .artifact-card') as HTMLButtonElement | null;
  if (!card) {
    card = document.createElement('button');
    card.type = 'button';
    card.className = 'artifact-card';
    card.innerHTML = '<span class="artifact-card-icon"></span>'
      + '<span class="artifact-card-body"><span class="artifact-card-title"></span><span class="artifact-card-sub"></span></span>'
      + ARTIFACT_CHEVRON;
    row.appendChild(card);
  }
  const data: Record<string, string> = {
    artifactKind: icon,
    docId: spec.docId,
    title: spec.title,
    format: spec.format,
    path: spec.path || '',
    source: spec.source || '',
    captureId: spec.captureId || '',
    captureKind: spec.captureKind || '',
  };
  for (const [k, v] of Object.entries(data)) if (row.dataset[k] !== v) row.dataset[k] = v;
  row.classList.toggle('is-live', live || (call && spec.live));
  const iconEl = card.querySelector('.artifact-card-icon') as HTMLElement;
  if (iconEl.dataset.icon !== icon) { iconEl.dataset.icon = icon; iconEl.innerHTML = ARTIFACT_ICONS[icon]; }
  const titleEl = card.querySelector('.artifact-card-title') as HTMLElement;
  if (titleEl.textContent !== spec.title) titleEl.textContent = spec.title;
  const subEl = card.querySelector('.artifact-card-sub') as HTMLElement;
  if (subEl.textContent !== subtitle) subEl.textContent = subtitle;
  const aria = `Open ${spec.title} — ${subtitle}`;
  if (card.getAttribute('aria-label') !== aria) card.setAttribute('aria-label', aria);
  // The quiet line above a meeting that is recording right now. Client
  // text, not a stored row; gone the moment the recording finishes.
  let note = row.querySelector(':scope > .artifact-note') as HTMLElement | null;
  if (live) {
    const text = `Recording started. The transcript builds as you talk, and you can keep messaging ${getAgentSpeaker()} while it records.`;
    if (!note) {
      note = document.createElement('div');
      note.className = 'artifact-note';
      row.insertBefore(note, card);
    }
    if (note.textContent !== text) note.textContent = text;
  } else {
    note?.remove();
  }
}

// ── Live call lines (docs/LIVE_VOICE.md §Recording) ─────────────────────
const LIVE_LINE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg>';

function createLiveLine(spec: LiveLineSpec): HTMLElement | null {
  if (!spec.text.trim()) return null;
  const user = spec.role === 'user';
  const row = chat.addLine(user ? 'You' : getAgentSpeaker(), spec.text, user ? 's0' : 'agent', {
    markdown: false, timestamp: spec.timestamp, detached: true,
  });
  if (!row) return null;
  if (!user) {
    row.classList.add('voice-bubble');
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.innerHTML = '<svg class="voice-waveform" viewBox="0 0 20 20" role="img" aria-label="Voice"><path d="M2 8v4m4-7v10m4-13v16m4-13v10m4-7v4"/></svg>';
    const text = row.querySelector('.text')!;
    text.before(bubble);
    bubble.append(text);
  }
  row.dataset.text = spec.text;
  applyLiveLine(row, spec);
  return row;
}

function applyLiveLine(row: HTMLElement, spec: LiveLineSpec): void {
  if (row.dataset.text !== spec.text) {
    row.dataset.text = spec.text;
    const text = row.querySelector('.text');
    if (text) text.innerHTML = renderUserText(spec.text);
  }
  row.classList.toggle('provisional', !!spec.provisional);
  if (spec.interrupted && !row.querySelector('.cut-off')) {
    const tag = document.createElement('small');
    tag.className = 'cut-off';
    tag.textContent = 'cut off';
    row.querySelector('.bubble')?.append(tag);
  }
  const verdict = spec.verdict;
  let badge = row.querySelector<HTMLElement>('.live-verdict');
  if (!verdict) { badge?.remove(); return; }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'live-verdict';
    row.querySelector('.bubble')?.append(badge);
  }
  badge.dataset.verdict = verdict.kind;
  badge.textContent = verdict.kind === 'confirmed' ? '✓' : '✗';
  badge.title = verdict.kind === 'confirmed' ? 'Confirmed' : verdict.correction;
  badge.setAttribute('aria-label', badge.title);
}

/** Slack-style "New" rule above the first unread message. Not a `.line`:
 *  carets, pins, highlight navigation and first-reply logic skip it. */
function createUnreadDivider(): HTMLElement {
  const div = document.createElement('div');
  div.className = 'unread-divider';
  div.setAttribute('role', 'separator');
  div.setAttribute('aria-label', 'New messages');
  div.innerHTML = '<span class="unread-divider-label">New</span>';
  return div;
}

/** Bottom-pinned "agent is working" line: three pulsing dots + a label
 *  ("Thinking", or the parsed heartbeat). A `.line.system` row so it's
 *  never mistaken for an agent bubble by caret/pin/first-reply logic. */
function createTurnStatus(spec: TurnStatusSpec): HTMLElement {
  const el = document.createElement('div');
  el.className = 'line system turn-status';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  const dots = document.createElement('span');
  dots.className = 'thinking-dots';
  dots.innerHTML = '<span></span><span></span><span></span>';
  const text = document.createElement('span');
  text.className = 'turn-status-text';
  el.appendChild(dots);
  el.appendChild(text);
  updateTurnStatus(el, spec);
  return el;
}

function updateTurnStatus(el: HTMLElement, spec: TurnStatusSpec): void {
  const text = el.querySelector('.turn-status-text');
  if (text && text.textContent !== spec.text) text.textContent = spec.text;
}

/** Reconciler-owned memo card (writer migration 2026-07-13). The
 *  decoration declares existence + timeline position; the card's data
 *  comes synchronously from memoCard's rec registry (IDB-mirrored).
 *  Registry miss (e.g. a stale decoration surviving a registry drop)
 *  renders nothing — returning null skips the spec cleanly. Playback
 *  state lives in the node; updateForSpec is deliberately a no-op so
 *  the node (and its playing <audio>) is never rebuilt. */
function createMemoCard(spec: MemoCardSpec): HTMLElement | null {
  const entry = memoCardMod.getRegistered(spec.memoId);
  if (!entry) return null;
  return memoCardMod.createCard(entry.rec);
}

/** Reconciler-owned system line (hardening phase 4). Same DOM shape as
 *  the legacy keyless chat.addSystemLine rows — `.line.system`,
 *  plain text — but keyed, so replays dedupe instead of stacking and
 *  the keyless-preservation exception below is no longer load-bearing
 *  for these (it stays for the boot HTML-snapshot rows until that
 *  writer migrates). */
function createSystemLine(spec: SystemLineSpec): HTMLElement {
  const div = document.createElement('div');
  div.className = 'line system';
  div.textContent = spec.text;
  return div;
}

/** One line for a turn Parley itself sent the agent: what it was for, and the
 *  full instruction behind a disclosure. Not a bubble: the user did not write it. */
export function parleyNoteSummary(text: string, agent: string): string {
  return /^📼 Recording /.test(text) ? `Transcript sent to ${agent} for summary` : `Parley sent ${agent} an instruction`;
}

function createParleyNote(spec: UserBubbleSpec, batch: boolean): HTMLElement | null {
  const el = chat.addLine('Parley', '', 'system parley-note', {
    markdown: false, timestamp: spec.timestamp, messageId: spec.key, batch,
  });
  if (!el) return null;
  const span = el.querySelector('.text') as HTMLElement | null;
  if (span) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = spec.displayText || parleyNoteSummary(spec.text, getAgentLabel());
    const body = document.createElement('div');
    body.className = 'parley-note-body';
    body.textContent = spec.text;
    details.append(summary, body);
    span.replaceChildren(details);
  }
  return el;
}

function createUser(spec: UserBubbleSpec, batch: boolean): HTMLElement | null {
  // Not the user's words: Parley's own instruction to the agent, or a
  // timeline event the gateway wrote itself (delegation finished, …).
  if (spec.origin === 'parley' || spec.origin === 'hermes') return createParleyNote(spec, batch);
  const cls = ['line', 's0'];
  if (spec.pending) cls.push('pending');
  if (spec.pending && spec.source === 'voice') cls.push('provisional');
  if (spec.failed) cls.push('failed');
  const el = chat.addLine('You', spec.text, cls.slice(1).join(' '), {
    markdown: false,
    timestamp: spec.timestamp,
    attachments: spec.attachments,
    messageId: spec.key,
    source: spec.source,
    pending: spec.pending,
    batch,
  });
  if (el) { applyTurnAck(el, spec); applyUserNotices(el, spec); }
  return el || null;
}

// the agent's per-message processing mark — the Parley twin of Slack's 👀
// reaction — and the "no reply" notice for a turn that failed or was
// stopped. Self-contained on purpose: one call site per create/update,
// so the mark can be flagged off or dropped without touching the rest.
// Delivery marks (2026-10-27, WhatsApp-style, following the pipeline's
// own states rather than forcing the model): ◷ only on this device →
// ✓ accepted by the proxy → ✓✓ the agent has it (its echo / durable
// row) → ✓✓ coloured once the agent STARTED on it (turn_start) — "seen"
// means the turn began, not that the server holds the bytes. A turn that
// failed or was stopped ends as ✗ (+ the inline "no reply" notice); a
// successful turn keeps the coloured ticks — the reply is the proof.
export interface DeliveryMark { glyph: string; title: string; state: string }

export function deliveryMark(spec: Pick<UserBubbleSpec, 'ack' | 'delivery' | 'failed' | 'pending'>): DeliveryMark | null {
  if (spec.failed) return { glyph: '!', title: 'Not sent — retry', state: 'failed' };
  switch (spec.ack) {
    case 'failure': return { glyph: '✗', title: 'The agent failed on this', state: 'failure' };
    case 'cancelled': return { glyph: '✗', title: 'Stopped', state: 'cancelled' };
    case 'processing': return { glyph: '✓✓', title: 'Seen — the agent is working on it', state: 'seen' };
    case 'success': return { glyph: '✓✓', title: 'Seen and answered', state: 'seen' };
    default: break;
  }
  switch (spec.delivery) {
    case 'delivered': return { glyph: '✓✓', title: 'Received by the agent', state: 'delivered' };
    case 'sent': return { glyph: '✓', title: 'Sent to Parley', state: 'sent' };
    case 'pending': return { glyph: '◷', title: 'Sending…', state: 'pending' };
    default: return null;
  }
}

/** The tick icons: a clock while sending, one check when the proxy has
 *  it, two overlapping checks once the agent has it (coloured by CSS once
 *  the agent started on it), an exclamation for a failed send, a cross
 *  for a failed or stopped turn. */
export function deliveryMarkSvg(state: string): string {
  const open = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
  switch (state) {
    case 'pending': return `${open}<circle cx="10" cy="10" r="6.5"/><path d="M10 6.5V10l2.5 1.5"/></svg>`;
    case 'sent': return `${open}<path d="M4 10.5l3.5 3.5L15 6.5"/></svg>`;
    case 'delivered':
    case 'seen': return `${open}<path d="M2.5 10.5l3.5 3.5L13 7"/><path d="M8.5 11.5l2 2L18 6.5"/></svg>`;
    case 'failed': return `${open}<circle cx="10" cy="10" r="6.5"/><path d="M10 6.8v3.7"/><path d="M10 13.2h.01"/></svg>`;
    default: return `${open}<path d="M6 6l8 8M14 6l-8 8"/></svg>`;   // failure / cancelled
  }
}

function applyTurnAck(el: HTMLElement, spec: UserBubbleSpec): void {
  const want = deliveryMark(spec);
  let mark = el.querySelector(':scope > .msg-foot > .line-ts > .turn-ack, :scope > .line-ts > .turn-ack, :scope > .turn-ack') as HTMLElement | null;
  if (!want) {
    mark?.remove();
  } else {
    if (!mark) {
      mark = document.createElement('span');
      mark.className = 'turn-ack';
      // Beside the time, to its LEFT (field 2026-10-27: "the way WhatsApp
      // does — in our case left rather than right — would leave the caret
      // menu un-crowded"). Inside .line-ts so the two-line stamp owns it.
      // The stamp lives in the message footer (2026-11-04); older bubble
      // shapes keep it as a direct child.
      const tsEl = el.querySelector(':scope > .msg-foot > .line-ts, :scope > .line-ts') as HTMLElement | null;
      if (tsEl) tsEl.insertBefore(mark, tsEl.querySelector('.line-ts-time') ?? tsEl.firstChild);
      else el.appendChild(mark);
    }
    if (spec.ack) mark.dataset.ack = spec.ack; else delete mark.dataset.ack;
    if (mark.dataset.state !== want.state) {
      mark.dataset.state = want.state;
      // Drawn ticks, not text glyphs (field 2026-11-04: "use Claude /
      // WhatsApp style for the checks"). data-glyph keeps the textual
      // meaning for tests and screen readers.
      mark.dataset.glyph = want.glyph;
      mark.innerHTML = deliveryMarkSvg(want.state);
      setTip(mark, want.title);
      mark.setAttribute('aria-label', want.title);
    }
  }
  let notice = el.querySelector(':scope > .turn-notice') as HTMLElement | null;
  if (!spec.turnNotice) {
    notice?.remove();
    return;
  }
  if (!notice) {
    notice = document.createElement('div');
    notice.className = 'turn-notice';
    el.appendChild(notice);
  }
  const text = spec.turnNotice === 'cancelled' ? 'Stopped — no reply.' : 'Turn failed — no reply.';
  if (notice.textContent !== text) notice.textContent = text;
  notice.dataset.kind = spec.turnNotice;
}

/** "Reduced for the agent" captions under the attachment chips. */
function applyUserNotices(el: HTMLElement, spec: UserBubbleSpec): void {
  const want = (spec.notices || []).join('\n');
  let box = el.querySelector(':scope > .attachment-notice') as HTMLElement | null;
  if (!want) { box?.remove(); return; }
  if (!box) {
    box = document.createElement('div');
    box.className = 'attachment-notice';
    const anchor = el.querySelector(':scope > .line-attachment-downloads') || el.querySelector(':scope > .line-attachments');
    if (anchor) anchor.after(box); else el.appendChild(box);
  }
  if (box.textContent !== want) box.textContent = want;
}

function createAssistant(spec: AssistantBubbleSpec, batch: boolean): HTMLElement | null {
  const cls = ['agent'];
  if (spec.streaming) cls.push('streaming');
  const el = chat.addLine(getAgentSpeaker(), spec.text, cls.join(' '), {
    markdown: true,
    timestamp: spec.timestamp,
    messageId: spec.key,
    replyId: spec.key,
    batch,
  });
  if (!el) return null;
  if (spec.streaming) ensureThinkingDots(el, spec.statusText);
  el.classList.toggle('blank', !(spec.text || '').trim());
  // Under virtualization the bubble's DOM is destroyed when it scrolls
  // outside the window. Reapply any persisted tts playback state (loaded
  // bar, played bar, .tts-* classes) AND replay attached cards so a
  // remounted bubble paints the user's last view instead of zeroed-out
  // bars + empty card slot.
  applyReplyPlayerState(el, spec.key);
  rehydrateCards(el, spec.key);
  // Reload / session-switch persistence: re-derive media cards from the
  // finalized body when the in-memory card store has nothing for this
  // reply (fresh page load, or a historical bubble backfilled during
  // resume). Streaming bubbles are skipped — their text is still growing
  // and the live handleReplyFinal lane owns their cards; a partial parse
  // could classify an incomplete markdown link. Parses once per replyId
  // (see ensureHistoricalCards) so this stays cheap under virt remounts.
  if (!spec.streaming) ensureHistoricalCards(el, spec.key, spec.text);
  return el;
}

function notificationEmoji(kind: string): string {
  if (kind === 'cron') return '⏰';
  if (kind === 'approval') return '⚠️';
  return '🔔';
}

function applyNotificationKindClass(el: HTMLElement, kind: string): void {
  for (const cls of Array.from(el.classList)) {
    if (cls.startsWith('notification-')) el.classList.remove(cls);
  }
  if (kind) el.classList.add(`notification-${kind}`);
}

function createNotification(spec: NotificationBubbleSpec, batch: boolean): HTMLElement | null {
  const emoji = notificationEmoji(spec.notificationKind);
  // Match the legacy handleNotification rendering verbatim: speaker
  // is the raw `kind` string (lowercase as the agent emits it) when
  // present, else "Notification". Smokes pattern-match on lowercase
  // 'cron' / 'reminder' substrings.
  const label = spec.notificationKind && spec.notificationKind !== 'notification'
    ? spec.notificationKind
    : 'Notification';
  const el = chat.addLine(`${emoji} ${label}`, spec.text, 'system notification', {
    markdown: true,
    timestamp: spec.timestamp,
    messageId: spec.key,
    batch,
  }) || null;
  if (el) {
    applyNotificationKindClass(el, spec.notificationKind || 'notification');
    if (spec.notificationKind === 'approval') renderApprovalCard(el, spec);
  }
  return el;
}

// ── Approval card ──────────────────────────────────────────
// The gateway approval prompt used to render as a plain markdown
// notification: a "⚠️ approval" speaker line, then the body's own
// "⚠️ Dangerous command requires approval:" header, the full command,
// the reason, and the "Reply /approve …" instructions — two stacked
// triangles, lots of dead space, nothing clickable, and no way to tell
// it had been approved from the Activity tray (field 2026-09-05). Now:
// ONE warning line (the speaker), the reason, the command collapsed by
// default, and a footer that is either Approve / Approve session / Deny
// or the outcome pill. State comes from the Activity store (the same
// record the tray renders), so approving anywhere flips the card.

const APPROVAL_SPEAKER = '⚠️ Hermes wants to run a command that needs your OK';
const APPROVAL_PEEK_MAX = 72;

function approvalItemFor(key: string): activityStore.ActivityItem | null {
  if (!key) return null;
  for (const item of activityStore.listActivity()) {
    if (item.kind !== 'approval') continue;
    if (item.id === key || item.messageId === key) return item;
  }
  return null;
}

function renderApprovalCard(el: HTMLElement, spec: NotificationBubbleSpec): void {
  const speaker = el.querySelector('.speaker') as HTMLElement | null;
  if (speaker && speaker.textContent !== APPROVAL_SPEAKER) speaker.textContent = APPROVAL_SPEAKER;
  const text = el.querySelector('.text') as HTMLElement | null;
  if (!text) return;
  el.dataset.approvalKey = spec.key;
  if (text.dataset.approvalRendered !== spec.key) {
    text.dataset.approvalRendered = spec.key;
    text.innerHTML = '';
    const { command, reason } = approvalFromEnvelope({ text: spec.text, command: spec.command, reason: spec.reason });
    const card = document.createElement('div');
    card.className = 'approval-card';
    if (reason) {
      const r = document.createElement('div');
      r.className = 'approval-reason';
      r.textContent = reason;
      card.appendChild(r);
    }
    if (command) {
      const det = document.createElement('details');
      det.className = 'approval-command';
      const sum = document.createElement('summary');
      const label = document.createElement('span');
      label.className = 'approval-command-label';
      label.textContent = 'Command';
      const peek = document.createElement('code');
      peek.className = 'approval-command-peek';
      const lines = command.split('\n').filter(l => l.trim());
      let first = lines[0] || '';
      if (first.length > APPROVAL_PEEK_MAX) first = first.slice(0, APPROVAL_PEEK_MAX - 1) + '…';
      peek.textContent = lines.length > 1 ? `${first}  +${lines.length - 1} more` : first;
      sum.appendChild(label);
      sum.appendChild(peek);
      const full = document.createElement('pre');
      full.className = 'approval-command-full';
      full.textContent = command;
      det.appendChild(sum);
      det.appendChild(full);
      // Clicks inside the card must not bubble to bubble-level handlers
      // (caret / select-on-click) — the summary toggle is the intent.
      det.addEventListener('click', (e) => e.stopPropagation());
      card.appendChild(det);
    } else if (!reason) {
      // Unrecognised shape — keep the body readable rather than blank.
      const body = document.createElement('div');
      body.className = 'approval-body';
      body.innerHTML = renderNotificationHtml(spec.text);
      card.appendChild(body);
    }
    const foot = document.createElement('div');
    foot.className = 'approval-foot';
    card.appendChild(foot);
    text.appendChild(card);
  }
  applyApprovalState(el);
}

function applyApprovalState(el: HTMLElement): void {
  const key = el.dataset.approvalKey || el.getAttribute(KEY_ATTR) || '';
  const item = approvalItemFor(key);
  // 'unknown' = no tray record (historical card from before the tray
  // existed, or evicted): render neither buttons nor an outcome.
  const state = item ? (item.resolved || 'pending') : 'unknown';
  if (el.dataset.approvalState !== state) el.dataset.approvalState = state;
  const foot = el.querySelector('.approval-foot') as HTMLElement | null;
  if (!foot) return;
  if (state === 'pending') {
    if (foot.querySelector('.approval-actions')) return;
    foot.innerHTML = '';
    const actions = document.createElement('div');
    actions.className = 'approval-actions';
    actions.setAttribute('aria-label', 'Approval actions');
    for (const [label, action] of APPROVAL_ACTION_LABELS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `approval-btn approval-btn-${action}`;
      btn.dataset.approvalAction = action;
      btn.textContent = label;
      btn.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        // Optimistic: disable until the /approve echo resolves the
        // record (backendEvents.handleUserMessage → activity-changed →
        // refreshApprovalCards flips the footer to the outcome pill).
        actions.querySelectorAll('button').forEach(b => { b.disabled = true; });
        actions.classList.add('is-sending');
        sendApprovalAction(item?.chatId ?? null, action, item?.messageId || key || null);
      };
      actions.appendChild(btn);
    }
    foot.appendChild(actions);
    return;
  }
  if (state === 'unknown') {
    if (foot.childElementCount) foot.innerHTML = '';
    return;
  }
  const label = APPROVAL_RESOLUTION_LABELS[state] || state.replace('_', ' ');
  let pill = foot.querySelector('.approval-state') as HTMLElement | null;
  if (!pill) {
    foot.innerHTML = '';
    pill = document.createElement('span');
    pill.className = 'approval-state';
    foot.appendChild(pill);
  }
  if (pill.dataset.resolution !== state) pill.dataset.resolution = state;
  if (pill.textContent !== label) pill.textContent = label;
}

/** Re-derive every rendered approval card's state from the Activity
 *  store. Cheap DOM patch (no re-projection) — wired to the store's
 *  change events below so approving in the tray, on another device, or
 *  by typing /approve flips the in-chat card too. */
export function refreshApprovalCards(root: ParentNode | null = null): void {
  const scope = root ?? (typeof document !== 'undefined' ? document : null);
  if (!scope) return;
  scope.querySelectorAll<HTMLElement>('.line.notification-approval').forEach(applyApprovalState);
}

if (typeof window !== 'undefined') {
  window.addEventListener('parley:activity-changed', () => refreshApprovalCards());
  window.addEventListener('parley:server-activity-changed', () => refreshApprovalCards());
}

/** Per-activity-row user expand choice, keyed by spec.key. Lives OUTSIDE
 *  the DOM so it survives the virtualizer unmount/remount — the row's
 *  element (and any dataset.expanded on it) is destroyed when it scrolls
 *  out of the window, so DOM-stored state was lost on scroll-away-and-back
 *  (field 2026-05-27 nit 3: collapse a tool list, scroll away + back, it
 *  re-expanded). Reset on session switch (resetActivityExpandState) so a
 *  session's tool lists default collapsed when you switch back to it. */
const activityExpandByKey = new Map<string, boolean>();
export function resetActivityExpandState(): void { activityExpandByKey.clear(); }

function createActivityRow(spec: ActivityRowSpec): HTMLElement {
  const row = document.createElement('div');
  row.className = 'activity-row';
  row.dataset.state = spec.complete ? 'complete' : 'in-progress';
  const summary = document.createElement('button');
  summary.type = 'button';
  summary.className = 'activity-row-summary';
  summary.setAttribute('aria-expanded', 'false');
  const full = document.createElement('div');
  full.className = 'activity-row-full';
  full.style.display = 'none';
  row.appendChild(summary);
  row.appendChild(full);

  // One-click toggle on the summary line. Previously this read
  // dataset.expanded (unset by default) and flipped it, so the FIRST click
  // just re-asserted the already-shown state → it took TWO clicks to
  // collapse (field 2026-05-27 nit 1). Flip the CURRENT effective state
  // instead, and persist per-key so the choice survives virt remount/scroll.
  summary.addEventListener('click', () => {
    const current = activityExpandByKey.has(spec.key)
      ? activityExpandByKey.get(spec.key)!
      : false;   // matches the collapsed-by-default in applyActivityRowView
    activityExpandByKey.set(spec.key, !current);
    applyActivityRowView(row, spec);
  });

  renderActivityRowBody(row, spec);
  return row;
}

// ── update ─────────────────────────────────────────────────────────────

function updateForSpec(el: HTMLElement, spec: BubbleSpec): void {
  switch (spec.kind) {
    case 'user':       return updateUser(el, spec);
    case 'assistant':  return updateAssistant(el, spec);
    case 'notification': return updateNotification(el, spec);
    case 'artifact':   return applyArtifactCard(el, spec);
    case 'liveLine':   return applyLiveLine(el, spec);
    case 'activityRow': return updateActivityRow(el, spec);
    case 'gap':        return updateGap(el, spec);
    case 'systemLine':
      if (el.textContent !== spec.text) el.textContent = spec.text;
      return;
    case 'turnStatus': return updateTurnStatus(el, spec);
    case 'unreadDivider': return;
    case 'memoCard':
      // No-op by design: waveform/status/transcript updates flow
      // through the card's own DOM hooks (memoCard.update / find), and
      // rebuilding would kill in-progress playback.
      return;
  }
}

// ── gap (discontinuity placeholder) ─────────────────────────────────────

/** Inline "…" marker at a discontinuity between two non-contiguous runs
 *  of loaded messages. Tapping it (or scrolling into it — wired in the
 *  pagination layer) loads the missing range. Renders the visible gap
 *  that replaces a SILENT hole, so a missing message is always
 *  recoverable rather than lost (#223 / missing-user-bubble class). */
function createGap(spec: GapBubbleSpec): HTMLElement {
  const row = document.createElement('div');
  row.className = 'transcript-gap';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'transcript-gap-btn';
  btn.innerHTML = '<span class="transcript-gap-dots">···</span><span class="transcript-gap-label">load messages</span>';
  btn.addEventListener('click', () => {
    if (row.classList.contains('loading')) return;
    row.classList.add('loading');
    // Read boundary/cursor from the dataset (kept current by updateGap)
    // rather than the create-time closure, so a re-rendered gap dispatches
    // its latest fill cursor.
    const afterRaw = row.dataset.afterId;
    row.dispatchEvent(new CustomEvent('parley:load-gap', {
      bubbles: true,
      detail: {
        key: row.dataset.key || spec.key,
        olderId: row.dataset.olderId || null,
        newerId: row.dataset.newerId || null,
        afterId: afterRaw ? Number(afterRaw) : null,
      },
    }));
  });
  row.appendChild(btn);
  applyGapBoundary(row, spec);
  return row;
}

function updateGap(el: HTMLElement, spec: GapBubbleSpec): void {
  applyGapBoundary(el, spec);
}

function applyGapBoundary(el: HTMLElement, spec: GapBubbleSpec): void {
  el.dataset.olderId = spec.olderId ?? '';
  el.dataset.newerId = spec.newerId ?? '';
  el.dataset.afterId = spec.afterId != null ? String(spec.afterId) : '';
}

function updateUser(el: HTMLElement, spec: UserBubbleSpec): void {
  if (spec.origin === 'parley' || spec.origin === 'hermes') { updateTimestamp(el, spec.timestamp); return; }
  // Pending → finalized class flip.
  el.classList.toggle('provisional', !!spec.pending && spec.source === 'voice');
  if (spec.pending) el.classList.add('pending');
  else el.classList.remove('pending');
  if (spec.failed) {
    el.classList.add('failed');
    ensureRetryRow(el, spec);
  } else {
    el.classList.remove('failed');
    el.querySelector('.send-failed-row')?.remove();
  }
  // Text: only update if changed. User bubbles are usually immutable
  // but the optimistic→echo round-trip can rewrite the text.
  const span = el.querySelector('.text') as HTMLElement | null;
  if (span) {
    // renderUserText matches chat.addLine's create path: escape + <br> for
    // newlines AND `> ` quote blocks → <blockquote>. Must mirror addLine or
    // the optimistic→echo round-trip would wipe a select-to-quote reply's
    // blockquote rendering.
    const want = renderUserText(spec.text || '');
    if (span.innerHTML !== want) span.innerHTML = want;
  }
  updateTimestamp(el, spec.timestamp);
  applyTurnAck(el, spec);
  applyUserNotices(el, spec);
}

function ensureRetryRow(el: HTMLElement, spec: UserBubbleSpec): void {
  if (el.querySelector('.send-failed-row')) return;
  const row = document.createElement('div');
  row.className = 'send-failed-row';
  const label = document.createElement('span');
  label.textContent = 'Send failed.';
  row.appendChild(label);
  const retry = document.createElement('button');
  retry.textContent = 'Retry';
  retry.onclick = (e) => {
    e.preventDefault();
    el.dispatchEvent(new CustomEvent('parley:retry-send', {
      bubbles: true,
      detail: { messageId: spec.key, text: spec.text },
    }));
  };
  row.appendChild(retry);
  el.appendChild(row);
}

function updateAssistant(el: HTMLElement, spec: AssistantBubbleSpec): void {
  // Text — re-render markdown only when the SOURCE changed. The
  // `data-text` mirror (stamped by chat.addLine on create and re-stamped
  // below) records the markdown this bubble last rendered; when it
  // matches the spec, skip miniMarkdown entirely. Two reasons:
  //   1. Cost: the old innerHTML comparison still PARSED the markdown on
  //      every reconcile of every assistant row — under the time-sliced
  //      backfill (one reconcile per batch over the whole window) that
  //      made update passes O(window × batches) in markdown parses.
  //   2. Correctness of the compare: the target/rel stamping below
  //      mutates the DOM AFTER innerHTML is set, so for any bubble with
  //      links `span.innerHTML !== rendered` was ALWAYS true and the
  //      bubble re-rendered (wiping selection/hydrated card state) on
  //      every reconcile.
  // Streaming rows still re-render per delta: each delta changes
  // spec.text, so the mirror mismatches until the next stamp.
  const span = el.querySelector('.text') as HTMLElement | null;
  if (span && (el.dataset.text ?? '') !== (spec.text || '')) {
    const rendered = renderAgentReply(spec.text || '');
    if (span.innerHTML !== rendered) {
      span.innerHTML = rendered;
      // Re-stamp anchor target/rel — miniMarkdown emits raw <a>.
      span.querySelectorAll('a').forEach(a => {
        a.target = '_blank';
        (a as HTMLAnchorElement).rel = 'noopener';
      });
    }
  }
  el.dataset.text = spec.text || '';

  // Streaming class. `blank` = no visible text yet, so the caret cursor
  // (which follows text) stays hidden and only the dots + label show.
  el.classList.toggle('blank', !(spec.text || '').trim());
  if (spec.streaming) {
    el.classList.add('streaming');
    ensureThinkingDots(el, spec.statusText);
  } else {
    el.classList.remove('streaming');
    el.querySelector('.thinking-dots')?.remove();
    el.querySelector('.thinking-label')?.remove();
  }
  updateTimestamp(el, spec.timestamp);
}

/** Markdown→HTML for a notification bubble's body. Exported so the
 *  update-path rendering can be unit-tested without a DOM. Notifications
 *  (incl. cron) carry real markdown, so this mirrors the assistant path
 *  rather than emitting escaped plaintext. */
export function renderNotificationHtml(text: string | undefined): string {
  // The "Recording started … /transcript.md" notice is a notification
  // bubble; its path must be a doc-open link like it is in agent bubbles
  // (2026-10-09 — the only transcript affordance in a meeting chat was
  // plain text).
  return linkifyCaptureDocs(miniMarkdown(text || ''));
}

function updateNotification(el: HTMLElement, spec: NotificationBubbleSpec): void {
  applyNotificationKindClass(el, spec.notificationKind || 'notification');
  if (spec.notificationKind === 'approval') {
    // Structured card owns .speaker/.text — never overwrite it with the
    // markdown body (that would resurrect the two-triangle layout).
    renderApprovalCard(el, spec);
    updateTimestamp(el, spec.timestamp);
    return;
  }
  const speaker = el.querySelector('.speaker') as HTMLElement | null;
  const label = spec.notificationKind && spec.notificationKind !== 'notification'
    ? spec.notificationKind
    : 'Notification';
  if (speaker) speaker.textContent = `${notificationEmoji(spec.notificationKind)} ${label}`;
  const span = el.querySelector('.text') as HTMLElement | null;
  if (span) {
    const rendered = renderNotificationHtml(spec.text);
    if (span.innerHTML !== rendered) {
      span.innerHTML = rendered;
      // Re-stamp anchor target/rel — miniMarkdown emits raw <a>.
      span.querySelectorAll('a').forEach(a => {
        a.target = '_blank';
        (a as HTMLAnchorElement).rel = 'noopener';
      });
    }
  }
  updateTimestamp(el, spec.timestamp);
}

function updateActivityRow(el: HTMLElement, spec: ActivityRowSpec): void {
  el.dataset.state = spec.complete ? 'complete' : 'in-progress';
  renderActivityRowBody(el, spec);
}

/** Timestamp for the day-boundary calc — only the bubble kinds that
 *  actually render a `.line-ts` (user / assistant / notification) carry a
 *  date sub-line. Gap + activity rows return null so they neither reset
 *  the day cursor nor get a (nonexistent) date stamped on them. */
function bubbleTimestamp(spec: BubbleSpec): number | null {
  switch (spec.kind) {
    case 'user':
    case 'assistant':
    case 'liveLine':
    case 'notification':
      return spec.timestamp;
    default:
      return null;
  }
}

/** Short, human date for the sub-line (e.g. "Mon, Jun 15"). Year is
 *  appended only when the message isn't from the current year, so the
 *  common case stays compact. */
function formatDate(timestamp: number): string {
  const d = new Date(timestamp);
  const nowYear = new Date().getFullYear();
  // One entry per calendar day ever shown (keyed with the current year,
  // which decides whether the year is printed).
  const key = `${nowYear}|${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  let text = dateTextByDay.get(key);
  if (text === undefined) {
    const sameYear = d.getFullYear() === nowYear;
    // Reuse the formatter: `toLocaleDateString(undefined, opts)` builds a
    // fresh Intl.DateTimeFormat on EVERY call (~60 µs in Chrome). This is
    // called for every rendered row on every store notify, i.e. per
    // streamed delta — it was two thirds of all main-thread time while a
    // reply streamed, and the cause of the composer's typing lag
    // (profiled on his Mac, 2026-11-29: 1288 of 1926 ms).
    const fmt = sameYear
      ? (dateFmtSameYear ??= new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }))
      : (dateFmtOtherYear ??= new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }));
    text = fmt.format(d);
    dateTextByDay.set(key, text);
  }
  return text;
}
let dateFmtSameYear: Intl.DateTimeFormat | null = null;
let dateFmtOtherYear: Intl.DateTimeFormat | null = null;
const dateTextByDay = new Map<string, string>();

/** Render the timestamp element as a two-line stack: a `.line-ts-time`
 *  span (HH:MM, always shown) above a `.line-ts-date` span (the date,
 *  whose visibility the reconcile walk toggles per day boundary). The
 *  date span is always populated so toggling `.has-date` is a pure CSS
 *  show/hide — no text churn. Keeps the legacy `.line-ts` element + its
 *  title (full date-time on hover) intact for everything that reads it
 *  (mark-unread, smokes). */
function updateTimestamp(el: HTMLElement, timestamp: number): void {
  const tsEl = el.querySelector('.line-ts') as HTMLElement | null;
  if (!tsEl) return;
  // Already stamped with this instant and built (rel + time + date spans):
  // nothing below can change. The reconcile walk calls this for EVERY
  // rendered row on EVERY store notify, so the unchanged case must cost
  // one lookup, not three querySelectors and two date formats. The
  // relative text is re-ticked by util/relativeTime.ts.
  if (tsEl.dataset.ts === String(timestamp) && tsEl.childElementCount >= 3) return;
  const d = new Date(timestamp);
  const timeText = `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
  const dateText = formatDate(timestamp);

  let timeSpan = tsEl.querySelector('.line-ts-time') as HTMLElement | null;
  let dateSpan = tsEl.querySelector('.line-ts-date') as HTMLElement | null;
  let relSpan = tsEl.querySelector('.line-ts-rel') as HTMLElement | null;
  if (!timeSpan || !dateSpan || !relSpan) {
    // First stamp on this element: build the time/date sub-spans. Clear
    // any legacy plain-text content chat.addLine seeded so we don't double
    // up the time — but keep a delivery mark that already sits here.
    const mark = tsEl.querySelector(':scope > .turn-ack');
    tsEl.textContent = '';
    timeSpan = document.createElement('span');
    timeSpan.className = 'line-ts-time';
    dateSpan = document.createElement('span');
    dateSpan.className = 'line-ts-date';
    // The footer shows the relative form ("8 minutes ago", Claude's
    // layout, 2026-11-04); the absolute spans stay for day headers and
    // everything that reads them. util/relativeTime.ts re-ticks it.
    relSpan = document.createElement('span');
    relSpan.className = 'line-ts-rel';
    if (mark) tsEl.appendChild(mark);
    tsEl.appendChild(relSpan);
    tsEl.appendChild(timeSpan);
    tsEl.appendChild(dateSpan);
  }
  if (timeSpan.textContent !== timeText) timeSpan.textContent = timeText;
  if (dateSpan.textContent !== dateText) dateSpan.textContent = dateText;
  const relText = formatRelative(timestamp);
  if (relSpan.textContent !== relText) relSpan.textContent = relText;
  if (tsEl.dataset.ts !== String(timestamp)) tsEl.dataset.ts = String(timestamp);

  setTip(tsEl, d.toLocaleString());
}

/** Set an element's tooltip text without fighting util/tooltip.ts: while
 *  a tooltip is pending or shown it parks `title` in `data-tip`, and
 *  re-setting `title` then brought the browser's own tooltip back beside
 *  ours (2026-11-05). */
function setTip(el: HTMLElement, text: string): void {
  if (el.hasAttribute('data-tip')) { if (el.getAttribute('data-tip') !== text) el.setAttribute('data-tip', text); return; }
  if (el.title !== text) el.title = text;
}

/** Toggle whether the date sub-line shows for this bubble. The reconcile
 *  walk turns it on for every dated row so each bubble carries its short
 *  date under the time. */
function setTimestampDateVisible(el: HTMLElement, visible: boolean): void {
  const tsEl = el.querySelector('.line-ts') as HTMLElement | null;
  if (!tsEl) return;
  tsEl.classList.toggle('has-date', visible);
}

// ── activity row helpers ───────────────────────────────────────────────

const ICON_SPINNER = `<svg class="ar-icon ar-icon-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.2-8.55"/></svg>`;
const ICON_CHECK = `<svg class="ar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 12 10 18 20 6"/></svg>`;
const ICON_TOOL = `<svg class="ar-icon ar-icon-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>`;

function renderLiveAsk(summary: HTMLElement, full: HTMLElement, ask: LiveAsk, steps: ActivityTool[]): void {
  const verdict = ask.verdict;
  const mark = verdict
    ? `<span class="live-verdict" data-verdict="${verdict.kind}" aria-label="${verdict.kind}">${verdict.kind === 'confirmed' ? '✓' : '✗'}</span>`
    : LIVE_LINE_ICON;
  summary.innerHTML = mark + `<span class="ar-summary-label">${escapeHtml(liveAskSummary(ask, getAgentLabel()))}</span>`;
  const lines = [ask.request];
  if (ask.pictures) lines.push(`${ask.pictures} camera picture${ask.pictures === 1 ? '' : 's'}`);
  // Keep tool and context disclosures mounted while the answer streams.
  if (!full.firstElementChild) {
    full.innerHTML = '<div class="live-ask-request"></div><div class="live-ask-tools"></div><div class="live-ask-content"></div>';
  }
  const request = full.querySelector('.live-ask-request')!;
  const question = lines.join('\n');
  if (request.textContent !== question) request.textContent = question;
  const tools = full.querySelector<HTMLElement>('.live-ask-tools')!;
  reconcileTools(tools, steps);
  tools.hidden = !steps.length;
  const content = full.querySelector('.live-ask-content')!;
  const answer = [ask.answer, verdict?.kind === 'confirmed' ? 'Confirmed' : verdict?.correction].filter(Boolean).join('\n');
  if (content.textContent !== answer) content.innerHTML = renderAgentReply(answer, escapeHtml);
  let details = full.querySelector(':scope > details');
  if (!ask.context.length) { details?.remove(); return; }
  if (!details) {
    details = document.createElement('details');
    details.innerHTML = '<summary>Call context</summary><div></div>';
    full.appendChild(details);
  }
  const digest = details.querySelector('div')!;
  const context = ask.context.join('\n');
  if (digest.textContent !== context) digest.textContent = context;
}

function renderActivityRowBody(row: HTMLElement, spec: ActivityRowSpec): void {
  const summary = row.querySelector('.activity-row-summary') as HTMLElement | null;
  const full = row.querySelector('.activity-row-full') as HTMLElement | null;
  if (!summary || !full) return;

  if (spec.liveAsk) {
    row.classList.add('live-ask');
    renderLiveAsk(summary, full, spec.liveAsk, spec.tools);
    applyActivityRowView(row, spec);
    return;
  }
  const n = spec.tools.length;
  const totalMs = spec.tools.reduce((acc, t) => acc + (t.durationMs || 0), 0);
  const inProgress = !spec.complete && spec.tools.some(t => t.result === undefined);
  const icon = inProgress ? ICON_SPINNER : ICON_CHECK;
  const tail = inProgress ? 'running…' : fmtDurationMs(totalMs) || 'done';
  summary.innerHTML = `${icon}<span class="ar-summary-label">${escapeHtml(`${n} tool${n === 1 ? '' : 's'}`)} · ${escapeHtml(tail)}</span>`;

  reconcileTools(full, spec.tools);
  applyActivityRowView(row, spec);
}

function reconcileTools(full: HTMLElement, tools: ActivityTool[]): void {
  const existing = new Map<string, HTMLElement>();
  for (const c of Array.from(full.children) as HTMLElement[]) {
    const id = c.dataset.callId;
    if (id) existing.set(id, c);
  }
  const visited = new Set<string>();
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    visited.add(t.callId);
    let entry = existing.get(t.callId);
    if (!entry) {
      entry = renderToolEntry(t);
      full.appendChild(entry);
    } else {
      updateToolEntry(entry, t);
    }
    if (full.children[i] !== entry) full.insertBefore(entry, full.children[i] || null);
  }
  for (const [id, el] of existing) if (!visited.has(id)) el.remove();
}

function applyActivityRowView(row: HTMLElement, spec: ActivityRowSpec): void {
  const full = row.querySelector('.activity-row-full') as HTMLElement | null;
  const summary = row.querySelector('.activity-row-summary') as HTMLElement | null;
  if (!full || !summary) return;
  const mode = settings.get().agentActivity;
  if (mode === 'off' && !spec.liveAsk) { row.style.display = 'none'; return; }
  row.style.display = '';
  // Default COLLAPSED, ALWAYS — including while the turn is actively
  // streaming. Only an explicit user toggle (activityExpandByKey,
  // per-key, reset on session switch) expands. Field 2026-08-11
  // (redacted, reaffirming a long-standing preference): during a long
  // tool-heavy turn the row used to auto-expand on stream-start and
  // collapse on completion — a distracting self-expanding/collapsing
  // flicker while waiting. The collapsed summary already shows the
  // live tool name + running count, so "agent is working" feedback
  // survives without the churn. (Previously the default was
  // isActivityStreaming(spec); 'full' vs 'summary' still never
  // force-expand historical rows, 'off' still hides.)
  const userChoice = activityExpandByKey.get(spec.key);
  const showFull = userChoice !== undefined ? userChoice : false;
  full.style.display = showFull ? '' : 'none';
  summary.setAttribute('aria-expanded', showFull ? 'true' : 'false');
  row.classList.toggle('is-expanded', showFull);
}

function renderToolEntry(t: ActivityTool): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'tool-row';
  wrap.dataset.callId = t.callId;
  const details = document.createElement('details');
  details.className = 'tool-row-details';
  const summary = document.createElement('summary');
  summary.className = 'tool-row-summary';
  summary.innerHTML = `${ICON_TOOL}${toolTitleHtml(t)}<span class="tool-row-meta"></span>`;
  details.appendChild(summary);
  // #229 field fix: the args/result <pre> blocks are the bulk of the render
  // cost and DOM bytes in tool-heavy histories (~88% of history rows are
  // tool rows), yet stay hidden until the user opens this specific row. The
  // collapsed summary (name + detail + duration) is enough to scan the turn;
  // build the body containers EMPTY and hydrate them lazily on first expand.
  const argsBlock = document.createElement('div');
  argsBlock.className = 'tool-args-block';
  details.appendChild(argsBlock);
  const resultEl = document.createElement('div');
  resultEl.className = 'tool-result-block';
  resultEl.style.display = 'none';
  details.appendChild(resultEl);
  wrap.appendChild(details);
  (wrap as any)._tool = t;
  // Duration is part of the collapsed summary line, so set it eagerly.
  updateToolMeta(wrap, t);
  details.addEventListener('toggle', () => {
    if (details.open) hydrateToolBody(wrap);
  });
  return wrap;
}

function updateToolEntry(wrap: HTMLElement, t: ActivityTool): void {
  (wrap as any)._tool = t;
  // Tool name (rarely changes, but tool_result can rename '(unknown)'
  // to a real name when call envelope was missed).
  const titleEl = wrap.querySelector('.tool-title') as HTMLElement | null;
  const nextTitle = toolTitleHtml(t);
  if (titleEl && titleEl.outerHTML !== nextTitle) titleEl.outerHTML = nextTitle;
  updateToolMeta(wrap, t);
  // Only re-render the (expensive) body if this row is currently expanded;
  // a collapsed row re-hydrates fresh the next time it's opened.
  const details = wrap.querySelector('.tool-row-details') as HTMLDetailsElement | null;
  if (details?.open) hydrateToolBody(wrap);
}

/** Set the duration shown in the collapsed tool-row summary. Cheap, so it
 *  always runs eagerly (unlike the body, which is deferred to #229). */
function updateToolMeta(wrap: HTMLElement, t: ActivityTool): void {
  const meta = wrap.querySelector('.tool-row-meta') as HTMLElement | null;
  if (!meta) return;
  const dur = fmtDurationMs(t.durationMs || 0);
  meta.textContent = dur ? ` · ${dur}` : '';
}

/** Build the args + result <pre> body for a tool row on demand (#229).
 *  Called from the details `toggle` handler (open) and from updateToolEntry
 *  for rows that are already open. Reads the latest spec stashed on `_tool`. */
function hydrateToolBody(wrap: HTMLElement): void {
  const t = (wrap as any)._tool as ActivityTool | undefined;
  if (!t) return;
  const argsBlock = wrap.querySelector('.tool-args-block') as HTMLElement | null;
  if (argsBlock) argsBlock.innerHTML = `<pre>${escapeHtml(formatArgs(t.args))}</pre>`;
  writeToolResultBody(wrap, t);
}

function writeToolResultBody(wrap: HTMLElement, t: ActivityTool): void {
  const resultEl = wrap.querySelector('.tool-result-block') as HTMLElement | null;
  if (!resultEl) return;
  if (t.result === undefined) return; // result not in yet — leave hidden
  if (t.result === null) {
    resultEl.style.display = '';
    resultEl.innerHTML = `<div class="tool-result-empty">no result</div>`;
    return;
  }
  const raw = typeof t.result === 'string' ? t.result : JSON.stringify(t.result);
  // A preview (the page cut this output; toolOutput.ts fetches the rest
  // the moment the row opens). Don't prettify a cut JSON string.
  const pretty = t.resultTruncated ? raw : prettifyMaybeJson(raw);
  resultEl.style.display = '';
  resultEl.innerHTML = `
    <div class="tool-result-arrow" aria-hidden="true">→</div>
    <pre class="tool-result-text">${escapeHtml(pretty)}</pre>
  `.trim();
  if (t.resultTruncated && t.rowId != null) {
    const note = document.createElement('button');
    note.type = 'button';
    note.className = 'tool-result-truncated';
    const previewKb = fmtBytes(raw.length);
    const total = fmtBytes(t.resultBytes);
    const failedBefore = fetchFailed(viewedChatForToolOutput(), t.rowId);
    note.textContent = failedBefore
      ? `Showing the first ${previewKb} of ${total} — couldn't load the rest. Tap to retry.`
      : `Showing the first ${previewKb} of ${total} — loading the rest…`;
    note.addEventListener('click', () => {
      note.textContent = `Showing the first ${previewKb} of ${total} — loading the rest…`;
      void ensureFullToolOutput(t.rowId!, { retry: true }).then((ok) => {
        if (!ok && note.isConnected) note.textContent = `Showing the first ${previewKb} of ${total} — couldn't load the rest. Tap to retry.`;
      });
    });
    resultEl.appendChild(note);
    if (!failedBefore) {
      void ensureFullToolOutput(t.rowId).then((ok) => {
        if (!ok && note.isConnected) note.textContent = `Showing the first ${previewKb} of ${total} — couldn't load the rest. Tap to retry.`;
      });
    }
  }
}

function formatArgs(args: unknown): string {
  if (args == null) return '';
  if (typeof args === 'string') return args;
  try { return JSON.stringify(args, null, 2); } catch { return String(args); }
}

function toolTitleHtml(t: ActivityTool): string {
  const title = toolDisplayTitle(t);
  const detailHtml = title.detail
    ? `<span class="tool-detail" title="${escapeHtml(title.detail)}">: ${escapeHtml(title.detail)}</span>`
    : '';
  return `<span class="tool-title"><span class="tool-name">${escapeHtml(title.name)}</span>${detailHtml}</span>`;
}

function toolDisplayTitle(t: ActivityTool): { name: string; detail: string } {
  const args = normalizeToolArgs(t.args);
  const result = normalizeToolResult(t.result);
  const rawName = typeof t.name === 'string' ? t.name.trim() : '';
  const lowerName = rawName.toLowerCase();
  const name = rawName && lowerName !== 'tool' && lowerName !== 'undefined' && lowerName !== '(unknown)'
    ? rawName
    : firstStringRaw(result, ['name', 'tool_name', 'skill', 'skill_name']) || inferToolName(args, result);
  return { name, detail: toolSummaryDetail(name, args, result) };
}


function inferToolName(
  args: Record<string, unknown> | null,
  result: Record<string, unknown> | null,
): string {
  const raw = firstStringRaw(args, ['type', 'kind']) || firstStringRaw(result, ['type', 'kind']);
  if (raw && raw !== 'function_call_output') return raw;
  if (Array.isArray(result?.matches)) return 'search_files';
  if (Array.isArray(result?.results)) return 'search';
  if (recordValue(result, 'job')) return 'cronjob';
  if (result?.success === true && typeof result?.description === 'string' && typeof result?.content === 'string') return 'skill_view';
  return 'tool';
}

function toolSummaryDetail(
  name: string,
  args: Record<string, unknown> | null,
  result: Record<string, unknown> | null,
): string {
  if (name === 'skill_view' || name === 'skill_edit' || name === 'skill_create') {
    return firstString(args, ['name', 'skill', 'skill_name', 'path'])
      || firstString(result, ['name', 'skill', 'skill_name', 'path']);
  }

  if (name === 'gog') {
    return firstString(args, ['description', 'title'])
      || firstString(result, ['description', 'title']);
  }

  if (name === 'cronjob' || recordValue(result, 'job')) {
    return nestedFirstString(result, [
      ['job', 'skill'],
      ['job', 'name'],
      ['skills', 0],
    ]) || firstString(result, ['skill', 'skill_name', 'name', 'title']);
  }

  return firstString(args, [
    'name',
    'path',
    'file',
    'command',
    'query',
    'q',
    'url',
    'title',
  ]) || firstString(result, [
    'description',
    'title',
    'name',
    'path',
    'file',
    'command',
    'query',
    'q',
    'url',
  ]);
}

function normalizeToolArgs(args: unknown): Record<string, unknown> | null {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  if (typeof args !== 'string') return null;
  const trimmed = args.trim();
  if (!trimmed || trimmed[0] !== '{') return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function normalizeToolResult(result: unknown): Record<string, unknown> | null {
  if (result == null) return null;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  if (typeof result !== 'string') return null;
  const trimmed = result.trim();
  if (!trimmed || trimmed[0] !== '{') return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function firstString(obj: Record<string, unknown> | null, keys: string[]): string {
  return compactToolDetail(firstStringRaw(obj, keys));
}

function nestedFirstString(obj: Record<string, unknown> | null, paths: Array<Array<string | number>>): string {
  for (const path of paths) {
    let cur: unknown = obj;
    for (const part of path) {
      if (cur && typeof cur === 'object') {
        cur = Array.isArray(cur)
          ? (typeof part === 'number' ? cur[part] : undefined)
          : (cur as Record<string, unknown>)[String(part)];
      } else {
        cur = undefined;
      }
    }
    if (typeof cur === 'string' && cur.trim()) return compactToolDetail(cur.trim());
  }
  return '';
}

function recordValue(obj: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  const value = obj?.[key];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstStringRaw(obj: Record<string, unknown> | null, keys: string[]): string {
  if (!obj) return '';
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function compactToolDetail(value: string): string {
  const oneLine = value.replace(/\s+/g, ' ');
  return oneLine.length > 80 ? `${oneLine.slice(0, 77)}…` : oneLine;
}

function prettifyMaybeJson(raw: string): string {
  if (!raw || (raw[0] !== '{' && raw[0] !== '[')) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && typeof (parsed as any).result === 'string') {
      const inner = (parsed as any).result.trim();
      if (inner && (inner[0] === '{' || inner[0] === '[')) {
        try { (parsed as any).result = JSON.parse(inner); } catch { /* leave */ }
      }
    }
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw;
  }
}

function fmtDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Dots (+ optional label) inside a streaming bubble whose reply hasn't
 *  started. Idempotent: creates once, then only updates the label text so
 *  a heartbeat upgrade never re-mounts (and re-animates) the dots. */
function ensureThinkingDots(el: HTMLElement, label?: string): void {
  let dots = el.querySelector<HTMLElement>('.thinking-dots');
  if (!dots) {
    dots = document.createElement('span');
    dots.className = 'thinking-dots';
    dots.innerHTML = `<span></span><span></span><span></span>`;
    const text = el.querySelector('.text');
    if (text) text.appendChild(dots);
    else el.appendChild(dots);
  }
  let lbl = el.querySelector<HTMLElement>('.thinking-label');
  if (label) {
    if (!lbl) {
      lbl = document.createElement('span');
      lbl.className = 'thinking-label';
      dots.insertAdjacentElement('afterend', lbl);
    }
    if (lbl.textContent !== label) lbl.textContent = label;
  } else {
    lbl?.remove();
  }
}

function getAgentSpeaker(): string {
  try {
    return getAgentLabel() || 'Agent';
  } catch {
    return 'Agent';
  }
}
