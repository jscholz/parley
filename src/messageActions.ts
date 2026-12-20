/**
 * @fileoverview Rewind and fork from a message (2026-11-04).
 *
 * Field: "they also have a rewind so that you can undo a send and redirect
 * the conversation … this is basically the exact functionality I want."
 *
 * The gateway offers two session commands to clients and nothing
 * finer: `/undo N` soft-deletes the last N user turns and everything
 * after them; `/branch <title>` copies the WHOLE session into a new chat
 * and replies with a link to it. So:
 *
 *   rewind to a user message  = /undo N, where N counts that message and
 *                               every later user turn; the message's text
 *                               goes back to the composer as a draft so
 *                               it can be edited and re-sent.
 *   fork from a message       = /branch, follow the link reply to the new
 *                               chat, then /undo there for any user turns
 *                               after the fork point (none when forking
 *                               from the latest message).
 *
 * The gateway's own destructive-command confirmation is OFF for Parley
 * tenants (approvals.destructive_slash_confirm: false): Parley asks once,
 * in its own dialog, before sending the undo.
 *
 * Both refuse while a turn is running: the gateway would refuse too (the
 * session lease), and the rows are about to change under the count.
 */
import { confirmDialog } from './confirmDialog.ts';
import * as transcriptStore from './transcript/store.ts';
import * as composerDrafts from './composerDrafts.ts';
import type { ConversationItem } from './transcript/types.ts';
import { log } from './util/log.ts';

const rowId = (r: ConversationItem): string => String(r.parley_id ?? r.id);
/** A user turn the gateway counts for /undo: a message, not a slash command
 *  (the gateway intercepts those before the session; a backend that persists
 *  them anyway must not inflate the count). */
const isUserTurn = (r: ConversationItem): boolean => r.role === 'user' && !/^\s*\//.test(r.content || '');

/** User turns to undo so that `messageId` and everything after it go:
 *  the message itself (when it is a user turn) plus every later user
 *  turn. 0 when the message is not in the rows. */
export function userTurnsFrom(rows: readonly ConversationItem[], messageId: string): number {
  const at = rows.findIndex((r) => rowId(r) === messageId);
  if (at < 0) return 0;
  let n = 0;
  for (let i = at; i < rows.length; i++) if (isUserTurn(rows[i])) n++;
  return n;
}

/** User turns strictly AFTER `messageId` — what a fork from an agent reply
 *  (or from a user message, keeping it) has to undo in the copy. */
export function userTurnsAfter(rows: readonly ConversationItem[], messageId: string): number {
  const at = rows.findIndex((r) => rowId(r) === messageId);
  if (at < 0) return 0;
  let n = 0;
  for (let i = at + 1; i < rows.length; i++) if (isUserTurn(rows[i])) n++;
  return n;
}

/** The `/?chat=<id>` link the agent's /branch reply carries. */
export function branchChatIdFromReply(text: string): string | null {
  const m = /[?&]chat=([^&\s)"'>]+)/.exec(text || '');
  return m ? decodeURIComponent(m[1]) : null;
}

/** The chat's user turns as the gateway will count them: durable rows plus
 *  sends still in flight (a rewind right after a send is THE case, and
 *  that send is not a durable row yet). */
export function turnRows(chatId: string): ConversationItem[] {
  const st = transcriptStore.getState(chatId);
  const rows: ConversationItem[] = [...st.durable];
  const seen = new Set(rows.map(rowId));
  const add = (id: string, text: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    rows.push({ id, parley_id: id, role: 'user', content: text });
  };
  // Echoed by the agent but not yet refetched as a durable row: the
  // window right after a reply lands, which is exactly when a rewind
  // of the send that caused it happens.
  for (const env of st.inflight as any[]) {
    if (env?.type === 'user_message' && typeof env.message_id === 'string') add(env.message_id, String(env.text ?? ''));
  }
  for (const p of st.pendingSends) {
    if ((p as any).failed) continue;
    add(p.messageId, p.text || '');
  }
  return rows;
}

function sendCommand(text: string): void {
  window.dispatchEvent(new CustomEvent('parley:send-command', { detail: { text } }));
}

function toast(message: string): void {
  try { window.dispatchEvent(new CustomEvent('parley:pin-error', { detail: { message } })); } catch { /* non-browser */ }
}

function turnRunning(chatId: string): boolean {
  return transcriptStore.peekState(chatId)?.turnActive === true;
}

export async function requestRewind(opts: { chatId: string; messageId: string; text: string }): Promise<boolean> {
  if (turnRunning(opts.chatId)) { toast('Wait for the agent to finish before rewinding'); return false; }
  const rows = turnRows(opts.chatId);
  const n = userTurnsFrom(rows, opts.messageId);
  if (n === 0) { toast('This message is not in the saved transcript yet'); return false; }
  const later = n - 1;
  const ok = await confirmDialog({
    title: 'Rewind to this message?',
    body: later === 0
      ? 'The agent forgets this message and its reply. The text comes back to the composer so you can change it and send again.'
      : `The agent forgets this message, its reply, and the ${later} later turn${later === 1 ? '' : 's'}. The text comes back to the composer so you can change it and send again.`,
    confirmLabel: 'Rewind',
    cancelLabel: 'Keep',
    danger: true,
  });
  if (!ok) return false;
  // Non-clobbering: whatever is in the box stays, the rewound text follows.
  composerDrafts.appendDraft(opts.chatId, opts.text);
  // Irreversible on the backend (the gateway soft-deletes, no restore for
  // gateway clients), so the command is HELD for a few seconds behind an
  // Undo — the mail-client undo-send pattern — on top of the dialog.
  holdRewind(n, opts.chatId);
  return true;
}

let rewindUndoWindowMs = 6_000;
/** Test hook: shorten the undo window. */
export function __setRewindUndoWindowMsForTests(ms: number): void { rewindUndoWindowMs = ms; }

let heldRewind: { timer: number; tick: number; el: HTMLElement } | null = null;

function holdRewind(n: number, chatId: string): void {
  cancelHeldRewind(false);
  const el = document.createElement('div');
  el.className = 'rewind-undo';
  el.setAttribute('role', 'status');
  const text = document.createElement('span');
  text.className = 'rewind-undo-text';
  const undo = document.createElement('button');
  undo.type = 'button';
  undo.className = 'rewind-undo-action';
  undo.textContent = 'Undo';
  el.append(text, undo);
  document.body.appendChild(el);
  const startedAt = Date.now();
  const render = () => {
    const left = Math.max(0, Math.ceil((startedAt + rewindUndoWindowMs - Date.now()) / 1000));
    text.textContent = `Rewinding ${n === 1 ? 'the last turn' : `${n} turns`} in ${left} s`;
  };
  render();
  const tick = window.setInterval(render, 250);
  const timer = window.setTimeout(() => {
    cancelHeldRewind(false);
    log(`[rewind] chat=${chatId.slice(-12)} → /undo ${n}`);
    sendCommand(`/undo ${n}`);
  }, rewindUndoWindowMs);
  undo.onclick = () => { cancelHeldRewind(true); };
  heldRewind = { timer, tick, el };
}

/** True when a rewind was pending and is now dropped. */
export function cancelHeldRewind(announce: boolean): boolean {
  if (!heldRewind) return false;
  window.clearTimeout(heldRewind.timer);
  window.clearInterval(heldRewind.tick);
  heldRewind.el.remove();
  heldRewind = null;
  if (announce) { log('[rewind] cancelled by Undo'); toast('Rewind cancelled — nothing was removed'); }
  return true;
}

export function __hasHeldRewindForTests(): boolean { return heldRewind !== null; }

interface PendingFork { chatId: string; undoCount: number; startedAt: number; unsubscribe: () => void; timer: number }
let pendingFork: PendingFork | null = null;

export async function requestFork(opts: { chatId: string; messageId: string; role: 'user' | 'assistant'; title: string }): Promise<boolean> {
  if (turnRunning(opts.chatId)) { toast('Wait for the agent to finish before forking'); return false; }
  if (pendingFork) { toast('A fork is already in progress'); return false; }
  const rows = turnRows(opts.chatId);
  // From a user message: keep it, drop what came after. From a reply:
  // keep the reply, drop the user turns after it.
  const undoCount = userTurnsAfter(rows, opts.messageId);
  const title = `${(opts.title || 'Chat').slice(0, 60)} (fork)`;
  log(`[fork] chat=${opts.chatId.slice(-12)} from ${opts.role} msg=${opts.messageId.slice(-12)} undo-after=${undoCount}`);
  sendCommand(`/branch ${title}`);
  toast(undoCount ? 'Forking… the copy opens shortly' : 'Forking…');
  const startedAt = Date.now();
  const finish = (): void => { if (pendingFork) { pendingFork.unsubscribe(); window.clearTimeout(pendingFork.timer); pendingFork = null; } };
  const unsubscribe = transcriptStore.subscribe((changed) => {
    if (!pendingFork || changed !== opts.chatId) return;
    const st = transcriptStore.getState(opts.chatId);
    const candidates = [...st.inflight.map((e: any) => String(e?.text ?? '')), ...st.durable.filter((r) => r.role === 'assistant').slice(-3).map((r) => r.content)];
    for (const text of candidates) {
      const newId = branchChatIdFromReply(text);
      if (!newId || newId === opts.chatId) continue;
      finish();
      log(`[fork] copy is ${newId.slice(-12)}; opening${undoCount ? ` and undoing ${undoCount}` : ''}`);
      window.dispatchEvent(new CustomEvent('parley:open-chat', { detail: { chatId: newId, msgId: null } }));
      if (undoCount > 0) {
        window.dispatchEvent(new CustomEvent('parley:send-command', { detail: { text: `/undo ${undoCount}`, chatId: newId } }));
      }
      return;
    }
  });
  const timer = window.setTimeout(() => {
    if (pendingFork && pendingFork.startedAt === startedAt) { finish(); toast('No reply to the fork request — the link, if any, is in the chat'); }
  }, 30_000);
  pendingFork = { chatId: opts.chatId, undoCount, startedAt, unsubscribe, timer };
  return true;
}

/** Wire the bubble buttons' events (chat.ts dispatches these). */
export function initMessageActions(opts: { viewedTitle: () => string }): void {
  window.addEventListener('parley:rewind-to', (ev) => {
    const d = (ev as CustomEvent<{ chatId: string; messageId: string; text: string }>).detail;
    if (d?.chatId && d.messageId) void requestRewind(d);
  });
  window.addEventListener('parley:fork-from', (ev) => {
    const d = (ev as CustomEvent<{ chatId: string; messageId: string; role: 'user' | 'assistant' }>).detail;
    if (d?.chatId && d.messageId) void requestFork({ ...d, title: opts.viewedTitle() });
  });
}
