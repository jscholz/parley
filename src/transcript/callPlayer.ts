/**
 * @fileoverview The call player: what a live call's card in the chat opens
 * (owner, box round 1). A call is NOT a document — meetings are the user's
 * records; a call is recorded on the box (audio, camera frames, its lines,
 * in the capture folder and in backups) and replayed here, in a sheet over
 * the chat, never in the documents drawer.
 *
 *   [call glyph] Title                                  ×
 *                Live call · 1:05 · with video
 *   [frame]  ───●──────── 0:12 · 3/14                     (when frames exist)
 *   [▶] [−15] ────────── 0:12 / 1:05 [+15] [1×]           (capturePlayer strip)
 *   +0:01  You    Hello there
 *   +0:03  Agent  Hi, how can I help?          (tap the time: seek)
 *
 * Reads only: GET /captures/{id} (length, frames, status), GET
 * /captures/{id}/lines, and the audio/frames routes the strips already use.
 * Centered card on desktop, bottom sheet on phones (CSS .call-player).
 */

import { apiUrl } from '../apiBase.ts';
import { getAgentLabel } from '../config.ts';
import { buildPlayerStrip, seekEngine, fmtClock, engineFor } from '../rightDrawer/capturePlayer.ts';
import { buildFrameStrip } from '../rightDrawer/captureFrames.ts';
import type { DocState } from '../rightDrawer/docStore.ts';
import { icon } from '../ui/icons.ts';
import { callCardSubtitle, liveLineLabel } from './liveCall.ts';

export interface CallLine { item_id: string; role: 'user' | 'assistant'; text: string; t_ms: number; interrupted?: boolean }

/** What the sheet shows for a capture, from its summary. Pure; unit-tested. */
export function callPlayerView(cap: { status?: string; duration_ms?: number; frame_count?: number; text_only?: boolean; title?: string } | null, fallbackTitle: string): {
  title: string; subtitle: string; playable: boolean; video: boolean;
} {
  const live = cap?.status === 'recording' || cap?.status === 'transcribing' || cap?.status === 'pending';
  const video = !cap?.text_only && (cap?.frame_count ?? 0) > 0;
  return {
    title: cap?.title || fallbackTitle || 'Live call',
    subtitle: callCardSubtitle({ live, text_only: cap?.text_only, durationMs: cap?.duration_ms, video }),
    // The stitched audio exists once the call has ended.
    playable: !!cap && !cap.text_only && !live && cap.status !== 'discarded',
    video,
  };
}

let openOverlay: HTMLElement | null = null;

export function closeCallPlayer(): void {
  if (!openOverlay) return;
  const o = openOverlay;
  openOverlay = null;
  const id = o.dataset.captureId || '';
  const audio = id ? engineFor(id) : null;
  if (audio && !audio.paused) audio.pause();
  o.dispatchEvent(new CustomEvent('call-player:closed'));
  o.remove();
}

export function isCallPlayerOpen(): boolean { return !!openOverlay; }

/** Open the player for one call. `title` is the card's, shown at once. */
export async function openCallPlayer(captureId: string, title: string): Promise<void> {
  closeCallPlayer();
  const overlay = document.createElement('div');
  overlay.className = 'call-player-overlay';
  overlay.dataset.captureId = captureId;
  const sheet = document.createElement('div');
  sheet.className = 'call-player';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', title || 'Live call');

  const head = document.createElement('div');
  head.className = 'call-player-head';
  const glyph = document.createElement('span');
  glyph.className = 'call-player-glyph';
  glyph.innerHTML = icon('liveCall', { size: 18 });
  const text = document.createElement('div');
  text.className = 'call-player-text';
  const h = document.createElement('div');
  h.className = 'call-player-title';
  h.textContent = title || 'Live call';
  const sub = document.createElement('div');
  sub.className = 'call-player-sub';
  sub.dataset.role = 'call-player-sub';
  sub.textContent = 'Live call';
  text.append(h, sub);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'call-player-close';
  close.setAttribute('aria-label', 'Close');
  close.innerHTML = icon('close', { size: 18 });
  head.append(glyph, text, close);
  sheet.appendChild(head);

  const media = document.createElement('div');
  media.className = 'call-player-media';
  sheet.appendChild(media);
  const list = document.createElement('ol');
  list.className = 'call-player-lines';
  list.dataset.role = 'call-player-lines';
  sheet.appendChild(list);

  overlay.appendChild(sheet);
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && openOverlay === overlay) { ev.preventDefault(); ev.stopPropagation(); closeCallPlayer(); }
  };
  document.addEventListener('keydown', onKey, true);
  overlay.addEventListener('call-player:closed', () => document.removeEventListener('keydown', onKey, true));
  overlay.addEventListener('click', (ev) => { if (ev.target === overlay) closeCallPlayer(); });
  close.addEventListener('click', closeCallPlayer);
  document.body.appendChild(overlay);
  openOverlay = overlay;
  close.focus();

  const id = encodeURIComponent(captureId);
  const [cap, lines] = await Promise.all([
    fetch(apiUrl(`/api/parley/captures/${id}`)).then((r) => (r.ok ? r.json() : null)).then((b) => b?.capture ?? null).catch(() => null),
    fetch(apiUrl(`/api/parley/captures/${id}/lines`)).then((r) => (r.ok ? r.json() : null)).then((b) => (Array.isArray(b?.lines) ? b.lines as CallLine[] : [])).catch(() => [] as CallLine[]),
  ]);
  if (openOverlay !== overlay) return;
  const view = callPlayerView(cap, title);
  h.textContent = view.title;
  sub.textContent = view.subtitle;
  sheet.dataset.video = view.video ? '1' : '0';
  if (view.playable) {
    if (view.video) media.appendChild(buildFrameStrip(captureId));
    const doc = { id: `call:${captureId}`, captureId, durationMs: cap?.duration_ms, title: view.title, content: '', format: 'markdown', source: 'capture', receivedAt: 0, updatedAt: 0 } as DocState;
    media.appendChild(buildPlayerStrip(doc));
  } else if (!cap) {
    media.appendChild(note('This call could not be loaded.'));
  } else if (view.subtitle.includes('recording')) {
    media.appendChild(note('The call is still going. Its recording plays here once it ends.'));
  }
  const agent = (() => { try { return getAgentLabel() || 'Agent'; } catch { return 'Agent'; } })();
  if (!lines.length) {
    const li = document.createElement('li');
    li.className = 'call-player-empty';
    li.textContent = 'Nothing was said.';
    list.appendChild(li);
  }
  for (const l of lines) {
    const li = document.createElement('li');
    li.className = 'call-player-line';
    li.dataset.role = l.role;
    const t = document.createElement('button');
    t.type = 'button';
    t.className = 'call-player-time';
    t.textContent = `+${fmtClock(l.t_ms / 1000)}`;
    t.setAttribute('aria-label', `Play from ${fmtClock(l.t_ms / 1000)}`);
    t.disabled = !view.playable;
    t.addEventListener('click', () => {
      seekEngine(captureId, l.t_ms / 1000);
      const a = engineFor(captureId);
      if (a && a.paused) void a.play().catch(() => { /* the strip says why */ });
    });
    const who = document.createElement('span');
    who.className = 'call-player-who';
    who.textContent = liveLineLabel(l.role, agent);
    const said = document.createElement('span');
    said.className = 'call-player-said';
    said.textContent = l.text + (l.interrupted ? ' (cut off)' : '');
    li.append(t, who, said);
    list.appendChild(li);
  }
}

function note(text: string): HTMLElement {
  const p = document.createElement('p');
  p.className = 'call-player-note';
  p.textContent = text;
  return p;
}
