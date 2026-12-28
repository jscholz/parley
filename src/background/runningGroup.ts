/**
 * @fileoverview Activity tab › "Running": background work across ALL
 * chats, above the inbox. Ephemeral (never stored), hidden when nothing
 * runs, and outside the unread/attention counts and the tab badge. One
 * entry per unit with its sub-agents. Two SIBLING controls per unit — an
 * open-the-chat button and a stop button (never one inside the other) —
 * and the stop stops all background work in that chat (the owner's
 * default; per-sub-agent stop is deliberately not offered).
 *
 * Updates patch the existing nodes in place, keyed by chat + unit, so a
 * keepalive neither steals focus nor re-enables a stop that is in flight.
 */
import { allBackground, stopBackground } from './store.ts';
import { childMeta, unitSubline, formatElapsed, stopErrorText, type ClientUnit } from './model.ts';
import { createMark } from './mark.ts';
import { chatTitleFor } from '../rightDrawer/modules/chatTitle.ts';
import { toast } from '../toast.ts';
import { supports } from '../capabilities.ts';

export type RunningOpenHandler = (chatId: string) => void;

/** Chats with a stop request in flight (survives repaints). */
const stopping = new Set<string>();

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function setText(node: Element | null, text: string): void {
  if (node && node.textContent !== text) node.textContent = text;
}

function buildUnit(chatId: string, onOpen: () => RunningOpenHandler | null): HTMLElement {
  const box = el('div', 'bg-run-unit');
  box.dataset.chatId = chatId;
  const head = el('div', 'bg-run-row bg-run-head');
  const open = el('button', 'bg-run-open');
  open.type = 'button';
  const ic = el('span', 'bg-run-ic');
  ic.appendChild(createMark('bg'));
  const text = el('span', 'bg-run-text');
  const l2 = el('span', 'bg-run-l2');
  l2.append(el('span', 'bg-run-sub'), el('span', 'bg-run-elapsed'));
  text.append(el('span', 'bg-run-l1'), l2);
  open.append(ic, text);
  open.addEventListener('click', () => onOpen()?.(chatId));
  head.appendChild(open);
  box.append(head, el('div', 'bg-run-kids'));
  return box;
}

function stopButton(chatId: string): HTMLButtonElement {
  const stop = el('button', 'bg-run-stop');
  stop.type = 'button';
  stop.title = 'Stop all background work in this chat';
  stop.setAttribute('aria-label', 'Stop all background work in this chat');
  stop.onclick = async () => {
    if (stopping.has(chatId)) return;
    stopping.add(chatId);
    stop.disabled = true;
    const r = await stopBackground(chatId);
    stopping.delete(chatId);
    if (!r.ok) {
      // Re-enable whichever button is on screen for this chat now.
      document.querySelectorAll<HTMLButtonElement>('.bg-run-unit .bg-run-stop').forEach((b) => {
        if (b.closest<HTMLElement>('.bg-run-unit')?.dataset.chatId === chatId) b.disabled = false;
      });
      toast(stopErrorText(r.status, r.error), 'err');
    }
  };
  return stop;
}

function paintUnit(box: HTMLElement, chatId: string, u: ClientUnit, now: number): void {
  box.dataset.unitId = u.id;
  if (u.status === 'stalling') box.dataset.quiet = 'true'; else delete box.dataset.quiet;
  const mark = box.querySelector<HTMLElement>('.bg-run-head .work-mark');
  if (mark) { if (u.status === 'stalling') mark.dataset.quiet = 'true'; else delete mark.dataset.quiet; }
  const title = chatTitleFor(chatId);
  setText(box.querySelector('.bg-run-l1'), u.label);
  const elapsed = u.status === 'stalling' ? '' : formatElapsed(u.startedLocal, now);
  const sub = unitSubline(u, title, now);
  setText(box.querySelector('.bg-run-sub'), elapsed && sub.endsWith(elapsed) ? sub.slice(0, sub.length - elapsed.length) : sub);
  const t = box.querySelector<HTMLElement>('.bg-run-elapsed');
  if (t) {
    setText(t, elapsed);
    const want = elapsed ? String(u.startedLocal) : '';
    if (want) { if (t.dataset.bgStarted !== want) t.dataset.bgStarted = want; } else delete t.dataset.bgStarted;
  }
  const open = box.querySelector<HTMLElement>('.bg-run-open');
  const label = `Open ${title}: ${u.label}, ${sub}`;
  if (open && open.getAttribute('aria-label') !== label) open.setAttribute('aria-label', label);
  // Stop: a sibling of the open button, present only when stoppable.
  const head = box.querySelector<HTMLElement>('.bg-run-head')!;
  let stop = head.querySelector<HTMLButtonElement>('.bg-run-stop');
  const canStop = u.stoppable && supports('background') !== false;
  if (canStop && !stop) { stop = stopButton(chatId); head.appendChild(stop); }
  if (!canStop && stop) { stop.remove(); stop = null; }
  if (stop) stop.disabled = stopping.has(chatId);
  // Sub-agent lines, keyed.
  const kids = box.querySelector<HTMLElement>('.bg-run-kids')!;
  const have = new Map<string, HTMLElement>();
  for (const k of Array.from(kids.children) as HTMLElement[]) if (k.dataset.kid) have.set(k.dataset.kid, k);
  u.children.forEach((c, i) => {
    const key = c.id || `${u.id}:${i}`;
    let row = have.get(key);
    if (!row) {
      row = el('div', 'bg-run-row bg-run-child');
      row.dataset.kid = key;
      const dot = el('span', 'bg-run-ic');
      dot.appendChild(el('span', 'bg-run-dot'));
      const tx = el('div', 'bg-run-text');
      tx.append(el('div', 'bg-run-l1'), el('div', 'bg-run-l2'));
      row.append(dot, tx);
    }
    have.delete(key);
    setText(row.querySelector('.bg-run-l1'), c.label);
    setText(row.querySelector('.bg-run-l2'), childMeta(c, u.status));
    const d = row.querySelector<HTMLElement>('.bg-run-dot')!;
    if (u.status === 'stalling' || (c.idle_s ?? 0) >= 3) d.dataset.quiet = 'true'; else delete d.dataset.quiet;
    if (kids.children[i] !== row) kids.insertBefore(row, kids.children[i] || null);
  });
  for (const r of have.values()) r.remove();
}

/** Bring the group in `host` in line with the store, patching in place.
 *  Returns whether anything is running. */
export function renderRunningGroup(host: HTMLElement, onOpen: RunningOpenHandler | null, now: number = Date.now()): boolean {
  const chats = allBackground(now);
  host.hidden = chats.length === 0;
  let sec = host.querySelector<HTMLElement>(':scope > .activity-sec');
  if (!sec) {
    sec = el('div', 'activity-sec');
    sec.append(el('span', '', 'Running'), el('span', 'activity-sec-n'));
    host.prepend(sec);
  }
  setText(sec.querySelector('.activity-sec-n'), `${chats.length} chat${chats.length === 1 ? '' : 's'}`);
  const have = new Map<string, HTMLElement>();
  for (const b of Array.from(host.querySelectorAll<HTMLElement>(':scope > .bg-run-unit'))) {
    have.set(`${b.dataset.chatId}|${b.dataset.unitId}`, b);
  }
  const handler = () => onOpen;
  let at = 1;   // after the section heading
  for (const { chatId, units } of chats) {
    for (const u of units) {
      const key = `${chatId}|${u.id}`;
      const box = have.get(key) ?? buildUnit(chatId, handler);
      have.delete(key);
      paintUnit(box, chatId, u, now);
      if (host.children[at] !== box) host.insertBefore(box, host.children[at] || null);
      at++;
    }
  }
  for (const b of have.values()) b.remove();
  return chats.length > 0;
}
