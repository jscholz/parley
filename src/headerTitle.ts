/**
 * @fileoverview Header session title — UX_DETERMINISM_PLAN Phase 0 #1.
 *
 * The header used to show only the brand. After the drawer closes on
 * mobile nothing on screen named the current session — that gap is how a
 * dictation this morning landed in the wrong chat (docs/UX_DETERMINISM_PLAN.md
 * §1: a boot-restore navigation superseded the user's tap 3s after the
 * click, and nothing on screen said the view had moved). This module keeps
 * one header element in sync with switchController's state so the current
 * (or about-to-be-current) session is always named:
 *
 *   - a switch in flight (optimisticId() set and not yet the viewed id) →
 *     "Opening <target title>…"
 *   - otherwise → the viewed session's title, or "New chat" if it has none
 *     yet, or empty if there's no viewed session at all (fresh boot before
 *     restore lands).
 *
 * Reads switchController (leaf, no app imports — see that module's header)
 * and sessionDrawer.getTitleForChat directly, the same way backendEvents.ts
 * already does (`sessionDrawer.getTitleForChat?.(id)`). sessionDrawer calls
 * sync() back into this module at every switch-begin / view-commit site, so
 * the two modules reference each other; both references are only ever
 * invoked from inside function bodies (never at module-evaluation time), so
 * the import cycle is inert rather than a load-order hazard.
 */

import * as switchCtl from './switchController.ts';
import * as sessionDrawer from './sessionDrawer.ts';
import { meetingsFor, progressLabel, reverifyIfInProgress } from './capture/meetingsIndex.ts';

let el: HTMLElement | null = null;

/** Grab the header title element. Idempotent — safe to call once at boot
 *  (sessionDrawer.init() does this) and harmless if called again. */
export function init(): void {
  el = document.getElementById('header-title');
  // Meetings land after boot (index refresh, capture_changed) — the
  // Transcript button must follow without a session switch.
  try { window.addEventListener('parley:meetings-changed', () => syncTranscriptButton()); } catch { /* non-browser */ }
}

/** Re-derive the header text from current switch state and write it iff
 *  changed. Cheap — call after anything that can move optimisticId()/
 *  viewedId() or change the viewed/target session's title. */
export function sync(): void {
  if (!el) return;
  const text = computeText();
  if (el.textContent !== text) el.textContent = text;
  syncTranscriptButton();
}

/** Transcript control (his 2026-10-09 asks): an action in the header row
 *  (not part of the session's name; the toolbar row it lived in is gone) — styled like the
 *  reader's "Open chat" link so the vocabulary matches. One click opens
 *  the newest meeting's transcript (on the shelf or rebuilt from the
 *  server — pins/drawer.ts openCaptureTranscript); when the chat has
 *  several meetings a ▾ caret lists them all, closed ones included
 *  (the Docs tab only shows what is still open). */
// Same diagonal arrow as the reader's "Open chat" (modules/doc.ts) — the
// two are each other's inverse, so they share the glyph (his nit 2026-10-09).
const SVG_TRANSCRIPT = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/></svg>';

let transcriptWrap: HTMLElement | null = null;
let transcriptMain: HTMLButtonElement | null = null;
let transcriptCaret: HTMLButtonElement | null = null;
let transcriptMenu: HTMLElement | null = null;

function fmtClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function fmtDur(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${m} min`;
}
function openTranscript(captureId: string): void {
  window.dispatchEvent(new CustomEvent('parley:open-transcript', { detail: { captureId } }));
}
function closeTranscriptMenu(): void {
  if (transcriptMenu) { transcriptMenu.remove(); transcriptMenu = null; }
  transcriptCaret?.setAttribute('aria-expanded', 'false');
}

function syncTranscriptButton(): void {
  const viewed = switchCtl.viewedId();
  const meetings = viewed && viewed === (switchCtl.optimisticId() || viewed) ? meetingsFor(viewed) : [];
  if (!meetings.length) {
    closeTranscriptMenu();
    if (transcriptWrap) { transcriptWrap.remove(); transcriptWrap = null; transcriptMain = null; transcriptCaret = null; }
    return;
  }
  const newest = meetings[0];
  if (!transcriptWrap) {
    // The header's action slot, just before new chat · shelf (the
    // toolbar row it used to live in is gone — spec A1, 2026-12-16).
    const slot = document.getElementById('header-actions-slot');
    if (!slot) return;
    transcriptWrap = document.createElement('div');
    transcriptWrap.className = 'transcript-ctl';
    transcriptMain = document.createElement('button');
    transcriptMain.type = 'button';
    transcriptMain.id = 'header-transcript-btn';
    transcriptMain.className = 'transcript-ctl-main';
    transcriptMain.onclick = (e) => {
      e.preventDefault();
      closeTranscriptMenu();
      const id = transcriptMain?.dataset.captureId;
      if (id) openTranscript(id);
    };
    transcriptCaret = document.createElement('button');
    transcriptCaret.type = 'button';
    transcriptCaret.id = 'header-transcript-menu-btn';
    transcriptCaret.className = 'transcript-ctl-caret';
    transcriptCaret.textContent = '▾';
    transcriptCaret.setAttribute('aria-label', 'All transcripts in this chat');
    transcriptCaret.setAttribute('aria-haspopup', 'menu');
    transcriptCaret.setAttribute('aria-expanded', 'false');
    transcriptCaret.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      if (transcriptMenu) { closeTranscriptMenu(); return; }
      const list = switchCtl.viewedId() ? meetingsFor(switchCtl.viewedId()!) : [];
      const menu = document.createElement('div');
      menu.className = 'transcript-menu';
      menu.setAttribute('role', 'menu');
      for (const mref of list) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'transcript-menu-item';
        item.setAttribute('role', 'menuitem');
        item.dataset.captureId = mref.id;
        const prog = progressLabel(mref);
        const when = `${fmtClock(mref.started_at)}${prog ? ` · ${prog}` : (fmtDur(mref.duration_ms) ? ` · ${fmtDur(mref.duration_ms)}` : '')}`;
        item.innerHTML = `<span class="transcript-menu-title"></span><span class="transcript-menu-meta"></span>`;
        (item.firstElementChild as HTMLElement).textContent = mref.title;
        (item.lastElementChild as HTMLElement).textContent = when;
        item.onclick = (ev) => { ev.preventDefault(); closeTranscriptMenu(); openTranscript(mref.id); };
        menu.appendChild(item);
      }
      transcriptWrap!.appendChild(menu);
      transcriptMenu = menu;
      transcriptCaret!.setAttribute('aria-expanded', 'true');
      const onDoc = (ev: Event) => {
        if (transcriptMenu && !transcriptWrap!.contains(ev.target as Node)) { closeTranscriptMenu(); document.removeEventListener('click', onDoc, true); }
      };
      document.addEventListener('click', onDoc, true);
      document.addEventListener('keydown', function onKey(ev) {
        if (ev.key === 'Escape') { closeTranscriptMenu(); document.removeEventListener('keydown', onKey); }
      });
    };
    transcriptWrap.appendChild(transcriptMain);
    transcriptWrap.appendChild(transcriptCaret);
    slot.appendChild(transcriptWrap);
  }
  transcriptMain!.dataset.captureId = newest.id;
  // "(live)" = mic still open, "(processing)" = mic stopped, finalize
  // pass running. Both are the ONLY states that can be stale on screen
  // (a missed completion envelope), so re-verify against the server
  // before claiming either; parley:meetings-changed repaints us.
  const prog = progressLabel(newest);
  if (prog) reverifyIfInProgress(newest);
  transcriptMain!.innerHTML = `${SVG_TRANSCRIPT}<span class="transcript-ctl-label"></span>`;
  (transcriptMain!.lastElementChild as HTMLElement).textContent = prog ? `Transcript (${prog})` : 'Transcript';
  transcriptMain!.title = `Open the transcript: ${newest.title}`;
  transcriptMain!.setAttribute('aria-label', transcriptMain!.title);
  transcriptCaret!.hidden = meetings.length < 2;
  transcriptCaret!.title = `${meetings.length} transcripts in this chat`;
}

function computeText(): string {
  const opt = switchCtl.optimisticId();
  const viewed = switchCtl.viewedId();
  // A switch is "in flight" from the header's perspective while the
  // optimistic target hasn't (yet) become the committed view — matches
  // the same optimistic-vs-viewed distinction switchController's own
  // focusedId() draws, just narrowed to the "still opening" case.
  if (opt && opt !== viewed) return `Opening ${titleFor(opt)}…`;
  if (viewed) return titleFor(viewed);
  return '';
}

function titleFor(id: string): string {
  return sessionDrawer.getTitleForChat?.(id) || 'New chat';
}
