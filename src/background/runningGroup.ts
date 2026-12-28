/**
 * @fileoverview Activity tab › "Running": background work across ALL
 * chats, above the inbox. Ephemeral (never stored), hidden when nothing
 * runs, and outside the unread/attention counts and the tab badge. One
 * entry per unit with its sub-agents; the stop control in the unit's
 * state slot stops all background work in that chat (the owner's default
 * — per-sub-agent stop is deliberately not offered); tapping an entry
 * opens its chat.
 */
import { allBackground, stopBackground } from './store.ts';
import { childMeta, unitSubline, formatElapsed, type BackgroundUnit } from './model.ts';
import { createMark } from './mark.ts';
import { chatTitleFor } from '../rightDrawer/modules/chatTitle.ts';
import { toast } from '../toast.ts';
import { supports } from '../capabilities.ts';

export type RunningOpenHandler = (chatId: string) => void;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function unitEntry(chatId: string, u: BackgroundUnit, now: number, onOpen: RunningOpenHandler | null): HTMLElement {
  const box = el('div', 'bg-run-unit');
  box.dataset.chatId = chatId;
  box.dataset.unitId = u.id;
  if (u.status === 'stalling') box.dataset.quiet = 'true';
  const head = el('div', 'bg-run-row bg-run-head');
  const ic = el('span', 'bg-run-ic');
  ic.appendChild(createMark('bg', u.status === 'stalling'));
  const text = el('div', 'bg-run-text');
  text.appendChild(el('div', 'bg-run-l1', u.label));
  const l2 = el('div', 'bg-run-l2');
  const sub = unitSubline(u, chatTitleFor(chatId), now);
  // Keep the elapsed part tickable in place ([data-bg-started]).
  const elapsed = u.status === 'stalling' ? '' : formatElapsed(u.started_at, now);
  if (elapsed && sub.endsWith(elapsed)) {
    l2.append(sub.slice(0, sub.length - elapsed.length));
    const t = el('span', '', elapsed);
    t.dataset.bgStarted = String(u.started_at);
    l2.appendChild(t);
  } else {
    l2.textContent = sub;
  }
  text.appendChild(l2);
  head.append(ic, text);
  // An agent that declared its routes without the stop route gets no stop.
  if (u.stoppable && supports('background') !== false) {
    const stop = el('button', 'bg-run-stop');
    stop.type = 'button';
    stop.title = 'Stop all background work in this chat';
    stop.setAttribute('aria-label', 'Stop all background work in this chat');
    stop.onclick = async (e) => {
      e.stopPropagation();
      stop.disabled = true;
      const r = await stopBackground(chatId);
      if (!r.ok) {
        stop.disabled = false;
        toast(r.status === 404 ? 'Nothing is running there any more.'
          : r.status === 501 ? 'This agent cannot stop background work.'
            : 'Could not stop the background work.', 'err');
      }
    };
    head.appendChild(stop);
  }
  box.appendChild(head);
  for (const c of u.children) {
    const row = el('div', 'bg-run-row bg-run-child');
    const dot = el('span', 'bg-run-ic');
    const d = el('span', 'bg-run-dot');
    const idle = c.idle_s ?? 0;
    if (u.status === 'stalling' || idle >= 3) d.dataset.quiet = 'true';
    dot.appendChild(d);
    const t = el('div', 'bg-run-text');
    t.append(el('div', 'bg-run-l1', c.label), el('div', 'bg-run-l2', childMeta(c, u.status)));
    row.append(dot, t);
    box.appendChild(row);
  }
  box.setAttribute('role', 'button');
  box.tabIndex = 0;
  box.setAttribute('aria-label', `${u.label}, ${sub}. Open the chat`);
  const open = () => onOpen?.(chatId);
  box.addEventListener('click', open);
  box.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === box) { e.preventDefault(); open(); }
  });
  return box;
}

/** Paint the group into `host` (replacing its content); returns whether
 *  anything is running. */
export function renderRunningGroup(host: HTMLElement, onOpen: RunningOpenHandler | null, now: number = Date.now()): boolean {
  const chats = allBackground(now);
  host.replaceChildren();
  host.hidden = chats.length === 0;
  if (!chats.length) return false;
  const sec = el('div', 'activity-sec');
  sec.append(el('span', '', 'Running'), el('span', 'activity-sec-n', `${chats.length} chat${chats.length === 1 ? '' : 's'}`));
  host.appendChild(sec);
  for (const { chatId, units } of chats) for (const u of units) host.appendChild(unitEntry(chatId, u, now, onOpen));
  return true;
}
