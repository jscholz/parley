// Right-side drawer host bootstrap. Individual drawer tabs live in
// src/rightDrawer/modules/* so adding another first-party tab follows a
// clear pattern: create a module, register it below, and listen for its
// store-change event here.

import { openCallPlayer } from '../transcript/callPlayer.ts';
import { progressLabel } from '../capture/meetingsIndex.ts';
import { hydrate as hydratePins } from './store.ts';
import { log } from '../util/log.ts';
import { createRightDrawerHost, type RightDrawerHost } from '../rightDrawer/host.ts';
import { hydrate as hydrateActivity, unresolvedApprovalCount, unreadActivityCount } from '../notifications/activityStore.ts';
import { createActivityModule, type ActivityOpenHandler, type ApprovalActionHandler } from '../rightDrawer/modules/activity.ts';
import { createPinsModule, type PinClickHandler } from '../rightDrawer/modules/pins.ts';
import { createDocModule, type DocModule } from '../rightDrawer/modules/doc.ts';

/** Phone width: the shelf is a full-screen sheet there (styles/app.css,
 *  max-width 699px — Drawer.ts's MOBILE_BREAKPOINT_PX). */
function isPhoneSheet(): boolean {
  return typeof window !== 'undefined' && window.innerWidth < 700;
}
import { initDocTabs } from '../rightDrawer/docTabs.ts';
import { initDocFullscreen } from '../rightDrawer/docFullscreen.ts';
import { currentDoc, hydrateDoc, listDocs, selectDoc, setDoc, setDocArtifact } from '../rightDrawer/docStore.ts';
import { isLiveCaptureDoc } from '../rightDrawer/modules/doc.ts';
import { initDocShelfSync, openDocByRef, type DocRef } from '../rightDrawer/docShelfSync.ts';
import { apiUrl } from '../apiBase.ts';
import { reconcileStaleCaptureDocs, installStaleLiveReconcileTriggers } from '../rightDrawer/docReconcile.ts';
import { totalUnreadCount } from '../notifications/badge.ts';
import * as settings from '../settings.ts';

let drawerEl: HTMLElement | null = null;
let pinPanelEl: HTMLElement | null = null;
let activityPanelEl: HTMLElement | null = null;
let countBanners: HTMLElement[] = [];
let activityCountBanners: HTMLElement[] = [];
let clearBtn: HTMLElement | null = null;
let titleEl: HTMLElement | null = null;
let statusEl: HTMLElement | null = null;
let statusTimer: number | null = null;
let drawerHost: RightDrawerHost | null = null;
let docModuleRef: DocModule | null = null;
let activePanel: 'pins' | 'activity' | 'doc' = 'pins';

/** ⌘0 → All artifacts (main.ts hotkey dispatcher, 2026-08-26): open the doc
 *  panel on the LIST view — the same aim-then-select routing the Docs
 *  rail button's click runs. Toggle parity like the ⌘1…9 tab hotkeys:
 *  with the list already in front the press closes the drawer. False
 *  when the doc module isn't registered (cached shell predating it), so
 *  the dispatcher leaves the keystroke to the browser. */
export function openAllDocs(): boolean {
  if (!drawerHost || !docModuleRef) return false;
  // An empty shelf has no list to show (the panel pins its view to the
  // empty state), so there the press is a plain toggle too.
  if (drawerHost.isOpen() && drawerHost.activeModuleId() === 'doc'
      && (docModuleRef.getView() === 'list' || docModuleRef.isEmpty())) {
    drawerHost.close();
    return true;
  }
  docModuleRef.setView('list');
  drawerHost.select('doc', { open: true });
  return true;
}

/** The header toggle's action (⌘⇧A, main.ts): close from any tab or a
 *  document reader; open on the remembered tab, or on Activity while an
 *  approval waits. False before the drawer exists. */
export function toggleRightDrawer(): boolean {
  if (!drawerHost) return false;
  drawerHost.toggle();
  return true;
}

/** "Go to tab" (⌘1 / ⌘2 / ⌘3, ⌘⇧P, ⌘⇧E): open the drawer on that tab;
 *  with the tab already on screen, nothing changes (not a toggle).
 *  Documents coming from another tab shows its list, as the tab click
 *  does; a reader already in front stays. */
export function goToRightDrawerTab(moduleId: 'doc' | 'pins' | 'activity'): boolean {
  if (!drawerHost) return false;
  if (moduleId === 'doc') {
    if (!docModuleRef) return false;
    if (drawerHost.activeModuleId() !== 'doc') docModuleRef.setView('list');
  }
  drawerHost.goTo(moduleId);
  return true;
}

/** Put a meeting's transcript in the reader. On the shelf → select it;
 *  closed earlier (Regression: returning to meetings lost context) → rebuild the doc from GET /captures/{id}/transcript,
 *  which carries the path identity, so a later live push refreshes the
 *  same entry instead of adding a twin. */
export async function openCaptureTranscript(captureId: string): Promise<boolean> {
  const doc = listDocs().find((d) => d.captureId === captureId);
  if (doc) {
    selectDoc(doc.id);
    docModuleRef?.setView('reader');
    drawerHost?.select('doc', { open: true });
    return true;
  }
  try {
    const res = await fetch(apiUrl(`/api/parley/captures/${encodeURIComponent(captureId)}/transcript`));
    if (res.status === 404) {
      showPinStatus('That transcript isn\'t available yet — it appears within a minute of the recording starting.', 'info');
      return false;
    }
    if (!res.ok) { showPinStatus(`Could not load the transcript (HTTP ${res.status}).`); return false; }
    const data = await res.json();
    if (typeof data?.content !== 'string') {
      showPinStatus('That meeting is in Recently Deleted — restore it to read the transcript.', 'info');
      return false;
    }
    const prog = progressLabel({ status: String(data.status || '') });
    setDoc({
      title: `${data.title || 'Meeting'}${prog ? ` (${prog})` : ''}`,
      content: data.content,
      format: typeof data.format === 'string' && data.format ? data.format : 'markdown',
      path: typeof data.path === 'string' ? data.path : undefined,
      chatId: typeof data.chat_id === 'string' ? data.chat_id : undefined,
      source: 'capture',
      captureId,
      startedAt: typeof data.started_at === 'number' ? data.started_at : undefined,
      durationMs: typeof data.duration_ms === 'number' ? data.duration_ms : undefined,
    }, { autoOpen: true });   // the doc-changed autoOpen handler opens the reader
    // …except a live meeting on a phone, which that handler leaves on the
    // shelf; here the user asked for it, so open it regardless.
    docModuleRef?.setView('reader');
    drawerHost?.select('doc', { open: true });
    return true;
  } catch (e) {
    showPinStatus(`Could not load the transcript: ${(e as Error)?.message || e}`);
    return false;
  }
}

/** Open what a transcript card points at (docs/ARTIFACTS.md) in the
 *  reader — the shelf's own path: select it when it is on the shelf,
 *  otherwise fetch the cached document (or the meeting's transcript) and
 *  shelve it. A meeting goes through openCaptureTranscript so it gets the
 *  same progress title and the same "not available yet" notices as every
 *  other way of opening one. */
export async function openArtifact(ref: DocRef): Promise<boolean> {
  if (ref.captureId) {
    const ok = await openCaptureTranscript(ref.captureId);
    if (ok && ref.artifactId) {
      const doc = listDocs().find((d) => d.captureId === ref.captureId);
      if (doc) setDocArtifact(doc.id, ref.artifactId, ref.chatId);
    }
    return ok;
  }
  const opened = await openDocByRef(ref);
  if (!opened) {
    showPinStatus('That document is no longer available — ask the agent to show it again.', 'info');
    return false;
  }
  if (opened.selected) {
    docModuleRef?.setView('reader');
    drawerHost?.select('doc', { open: true });
  }
  return true;
}

function defaultDrawerWidthPx(): number {
  return Math.max(320, Math.min(Math.round(window.innerWidth * 0.24), 420));
}

// Drag ceiling = a user-tunable % of the window (settings → Display → Panel
// max width). No absolute px cap so the pin/docs drawer can read as a main
// column on a wide external monitor. Mirrors main.ts's sidebar helper.
function maxDrawerWidthPx(): number {
  return Math.max(320, Math.round(window.innerWidth * (settings.get().panelMaxWidthPct / 100)));
}

function isOpen(): boolean { return !!drawerHost?.isOpen(); }
function openDrawer(): void { drawerHost?.open(); }

/** ONE-NUMBER RULE (regression, counts disagreed):
 *  every NUMERIC badge in the app shows the same quantity — N = chat
 *  unreads from the server (the number the OS dock badge and the
 *  session chips already derive from). Everything else demotes:
 *    pins      → no numeric badge (inventory, not attention — the
 *                count is visible inside the tab)
 *    activity  → number ONLY for pending approvals (a blocking alarm,
 *                urgent-styled, semantically unmistakable); mere
 *                unread tray items show a DOT, not a number
 *    drawer toggle (header / rail) → N (chat unread)
 *    shelf (header) → pending approvals only, urgent-styled
 *  Divergent-looking numbers are now impossible: there is only one
 *  number, sourced from one accessor (badge.ts). */
function refreshCountBanner(): void {
  // Pins: numeric badge retired under the one-number rule.
  for (const banner of countBanners) { banner.hidden = true; }
  refreshCombinedBanner();
  refreshRailCounts();
}

/** Inventory (Regression: how many messages are pinned, how many
 *  artifacts are open) is part of the panel TITLE — "Saved · 2",
 *  "Documents · 10" — rendered by the host from each module's count().
 *  It used to be a chip on the rail button; on the phone a number on an
 *  icon reads as an attention badge, and the field read "2" + "10" as the
 *  parts of the app badge's "12" (2026-11-23). The rail now carries
 *  attention only (the bell's dot / approvals count). */
function refreshRailCounts(): void {
  drawerHost?.refreshTitle();
}

/** Header badges (spec A1–A3, 2026-12-16): each icon counts its OWN
 *  thing. The drawer toggle (#chat-unread-count on phone, #sb-toggle-count
 *  on the desktop rail) carries chat unread — the left drawer's quantity,
 *  the app's one number; the shelf (#right-drawer-count) carries pending
 *  approvals, the shelf's blocking alarm. */
function refreshCombinedBanner(): void {
  const setBadge = (el: HTMLElement | null, n: number) => {
    if (!el) return;
    if (n <= 0) { el.hidden = true; el.textContent = '0'; }
    else { el.hidden = false; el.textContent = n > 99 ? '99+' : String(n); }
  };
  const unread = totalUnreadCount();
  setBadge(document.getElementById('chat-unread-count'), unread);
  setBadge(document.getElementById('sb-toggle-count'), unread);
  const shelf = document.getElementById('right-drawer-count');
  if (shelf) shelf.classList.add('urgent');
  const approvals = unresolvedApprovalCount();
  setBadge(shelf, approvals);
  // The badge is attention only (pending approvals) — say so in the
  // button's name, since a desktop shows it as a bare dot.
  const btn = document.getElementById('btn-right-drawer');
  if (btn) {
    btn.setAttribute('aria-label', approvals > 0
      ? `Toggle right drawer — ${approvals} need${approvals === 1 ? 's' : ''} approval`
      : 'Toggle right drawer');
  }
}

function refreshActivityCountBanner(): void {
  const urgent = unresolvedApprovalCount();
  const unread = unreadActivityCount();
  for (const banner of activityCountBanners) {
    banner.classList.toggle('urgent', urgent > 0);
    // One-number rule: a NUMBER here means pending approvals (a
    // blocking alarm). Unread tray items are a DOT — new-activity
    // hint, not a count competing with the app's one number.
    banner.classList.toggle('dot-only', urgent === 0 && unread > 0);
    if (urgent > 0) {
      banner.hidden = false;
      banner.textContent = urgent > 99 ? '99+' : String(urgent);
    } else if (unread > 0) {
      banner.hidden = false;
      banner.textContent = '';
    } else {
      banner.hidden = true;
      banner.textContent = '0';
    }
  }
  refreshCombinedBanner();
}

/** Unread dot on the Docs rail button — set when a doc push arrives
 *  without being shown (SSE ring replays for other chats / boot),
 *  cleared when the Docs tab is selected. */
function setDocDot(on: boolean): void {
  const dot = document.getElementById('doc-drawer-dot-rail');
  if (dot) dot.hidden = !on;
}

/** Transient drawer status. Renders as a FLOATING bubble overlaying
 *  the drawer content (Regression: the old in-flow banner
 *  shifted the whole panel down while visible). kind 'info' = neutral
 *  (benign events like closing a doc); 'error' = danger styling. */
function hidePinStatus(): void {
  if (statusTimer != null) { window.clearTimeout(statusTimer); statusTimer = null; }
  if (!statusEl) return;
  statusEl.classList.remove('visible');
  statusEl.hidden = true;
  statusEl.textContent = '';
}

/** Phone, sheet closed: the notice floats over the app instead. The
 *  status bubble lives INSIDE the shelf, and opening a full-screen sheet
 *  to show one line buried the recording pill under it — the capture
 *  pill's "Recording started" notice rides this channel (spec
 *  2026-12-16, E3: starting a recording must not cover the pill). */
let floatEl: HTMLElement | null = null;
let floatTimer: number | null = null;
function showFloatingStatus(message: string, kind: 'error' | 'info'): void {
  if (!floatEl) {
    floatEl = document.createElement('div');
    floatEl.className = 'pin-drawer-status shelf-float-status';
    floatEl.setAttribute('role', 'status');
    floatEl.setAttribute('aria-live', 'polite');
    floatEl.title = 'Tap to dismiss';
    floatEl.addEventListener('click', () => { if (floatEl) floatEl.hidden = true; });
    document.body.appendChild(floatEl);
  }
  floatEl.textContent = message;
  floatEl.classList.toggle('info', kind === 'info');
  floatEl.hidden = false;
  if (floatTimer != null) window.clearTimeout(floatTimer);
  floatTimer = window.setTimeout(() => { if (floatEl) floatEl.hidden = true; }, 5000);
}

function showPinStatus(message: string, kind: 'error' | 'info' = 'error'): void {
  if (isPhoneSheet() && !isOpen()) { showFloatingStatus(message, kind); return; }
  if (!statusEl) return;
  statusEl.textContent = message;
  statusEl.hidden = false;
  statusEl.classList.add('visible');
  statusEl.classList.toggle('info', kind === 'info');
  openDrawer();
  if (statusTimer != null) window.clearTimeout(statusTimer);
  statusTimer = window.setTimeout(hidePinStatus, 5000);
}

export function initPinDrawer(opts: {
  onPinClick: PinClickHandler;
  onActivityOpen?: ActivityOpenHandler;
  onApprovalAction?: ApprovalActionHandler;
  /** Doc reader → companion session ("Open chat", 2026-08-26): capture
   *  docs know their chat (doc_show chat_id); this routes the link
   *  through the same drill machinery pin jumps use. */
  onOpenChat?: (chatId: string, artifactId?: string | null) => void;
  /** The chat on screen — a clicked transcript card belongs to it. */
  getViewedChatId?: () => string | null;
}): void {
  if (drawerEl) return;
  drawerEl = document.getElementById('pin-drawer');
  const listEl = document.getElementById('pin-drawer-list');
  pinPanelEl = document.getElementById('pin-drawer-panel');
  activityPanelEl = document.getElementById('activity-drawer-panel');
  const activityListEl = document.getElementById('activity-drawer-list');
  const activityEmptyEl = document.getElementById('activity-drawer-empty');
  const docPanelEl = document.getElementById('doc-drawer-panel');
  const docBodyEl = document.getElementById('doc-drawer-body');
  const docEmptyEl = document.getElementById('doc-drawer-empty');
  const emptyEl = document.getElementById('pin-drawer-empty');
  statusEl = document.getElementById('pin-drawer-status');
  // Tap to dismiss (Regression: the notice could not be dismissed). The bubble also sits at the BOTTOM of the
  // drawer now (styles/app.css) so it never covers a doc's header × .
  statusEl?.addEventListener('click', () => hidePinStatus());
  statusEl?.setAttribute('title', 'Tap to dismiss');
  titleEl = document.getElementById('right-drawer-title');
  clearBtn = document.getElementById('pin-drawer-clear');
  countBanners = [document.getElementById('pin-drawer-count'), document.getElementById('pin-drawer-count-rail')]
    .filter((el): el is HTMLElement => el !== null);
  activityCountBanners = [document.getElementById('activity-drawer-count'), document.getElementById('activity-drawer-count-rail')]
    .filter((el): el is HTMLElement => el !== null);

  if (!drawerEl || !listEl || !emptyEl || !pinPanelEl || !activityPanelEl || !activityListEl || !activityEmptyEl) {
    log('[pin-drawer] required DOM elements missing — drawer disabled');
    return;
  }
  hydrateActivity();
  // Pins must hydrate BEFORE the host below runs its initial render
  // (host.select at create time, plus an immediate onOpen render when
  // the expanded pref restores the drawer open). chat.ts also calls
  // hydratePins, but only after an awaited IDB read — too late for this
  // first paint, which is how the pin bar booted empty until toggled
  // (Regression, CAP). hydrate() is idempotent; the sync
  // localStorage load runs before any await.
  void hydratePins();
  // Sync localStorage read — a persisted doc paints on the host's initial
  // render (autoOpen=false, so boot never yanks the drawer open).
  hydrateDoc();
  // Cross-device shelf (2026-10-24): after local hydrate, reconcile with
  // the proxy's shelf and keep it updated from here on.
  initDocShelfSync();
  // Boot sweep: persisted capture docs still titled "(live)" are checked
  // against the capture manifest and healed/removed ("Meeting 2026-08-24
  // (live)" Regression — the finished doc_show is a one-shot
  // SSE envelope this client may never have heard). Fire-and-forget:
  // rendering never waits on it.
  void reconcileStaleCaptureDocs();
  installStaleLiveReconcileTriggers();

  // Built ahead of the host so (a) the rail-button listener below can
  // aim its view and (b) the doc tabs can hold a direct handle.
  const docModule: DocModule | null = docPanelEl && docBodyEl && docEmptyEl
    ? createDocModule({
        panel: docPanelEl,
        body: docBodyEl,
        empty: docEmptyEl,
        onOpenChat: opts.onOpenChat,
        onSelect: () => {
          activePanel = 'doc';
          setDocDot(false);
          // Panel-open sweep — the retry lane for stale "(live)" capture
          // docs when the boot sweep lost to a network blip (docReconcile
          // dedupes concurrent runs; no live-titled docs = no requests).
          void reconcileStaleCaptureDocs();
        },
      })
    : null;
  docModuleRef = docModule;
  // Full-screen reading mode (2026-11-03): borrows the doc body node and
  // drives the module's view from the overlay's tab strip.
  if (docModule && docBodyEl) {
    initDocFullscreen({
      body: docBodyEl,
      setView: (v) => docModule.setView(v),
      // select('doc') renders the module even while the drawer is closed
      // (mobile), without opening it.
      render: () => drawerHost?.select('doc'),
    });
  }

  // The Documents TAB aims the doc panel at its LIST (the one list:
  // open documents first, then recently closed). Capture-phase and
  // registered BEFORE the host wires its own capture listener on the
  // same button, so the view is aimed by the time the host renders.
  //   • reading a document on this tab → back to the list (the tab is the
  //     way home; the host's go-to would otherwise do nothing here)
  //   • coming from another tab → the list
  //   • already on the list → nothing (tabs never close the drawer)
  // An empty shelf has no list (the panel shows its empty state), so the
  // reader branch is skipped there.
  if (docModule) {
    document.getElementById('btn-doc-drawer-rail')?.addEventListener('click', (e) => {
      if (drawerHost?.isOpen() && drawerHost.activeModuleId() === 'doc'
          && docModule.getView() === 'reader' && !docModule.isEmpty()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
        docModule.setView('list');
        drawerHost.render();
        return;
      }
      if (drawerHost?.activeModuleId() !== 'doc') docModule.setView('list');
    }, true);
  }

  drawerHost = createRightDrawerHost({
    drawerId: 'pin-drawer',
    titleEl,
    clearButton: clearBtn,
    defaultModuleId: activePanel,
    modules: [
      createActivityModule({
        panel: activityPanelEl,
        list: activityListEl,
        empty: activityEmptyEl,
        onOpen: opts.onActivityOpen ?? null,
        onApprovalAction: opts.onApprovalAction ?? null,
        onSelect: () => { activePanel = 'activity'; },
      }),
      createPinsModule({
        panel: pinPanelEl,
        list: listEl,
        empty: emptyEl,
        onPinClick: opts.onPinClick,
        onSelect: () => { activePanel = 'pins'; },
      }),
      // Docs tab is optional chrome: index.html may predate it (cached
      // app shell) — register only when its elements exist.
      ...(docModule ? [docModule] : []),
    ],
    bodyClass: 'pin-drawer-open',
    prefKey: 'parley.pin-drawer.expanded',
    // The drawer reopens on the tab it was closed on, across reloads.
    tabPrefKey: 'parley.pin-drawer.tab',
    // No rail (2026-12-25): collapsed = nothing on the right edge, and
    // the slide reveals the whole panel.
    railPx: 0,
    // The header toggle opens on Activity while an approval waits.
    attention: { moduleId: 'activity', pending: () => unresolvedApprovalCount() > 0 },
    // Header drawer-toggle (mobile consolidation 2026-07-09; desktop too
    // since the rail went, 2026-12-25): one button opens/closes the right
    // drawer at its remembered tab (or Activity while an approval waits);
    // the tabs live inside the drawer.
    // Registered as CHROME toggle (not an ad-hoc listener) so Drawer.ts
    // stopPropagation()s the tap and the drawers registry exempts it
    // from click-outside handlers. The ad-hoc listener it replaces had
    // two bugs on mobile: (1) with the drawer OPEN, the drawer's own
    // capture-phase click-outside closed it before the bubble-phase
    // listener re-opened it — the button could never close the drawer;
    // (2) with the SIDEBAR open, the sidebar's click-outside counted
    // the tap as "outside" and closed the sidebar out from under the
    // user (mobile-drawer-swipes phase-3 regression).
    chromeToggleIds: ['btn-right-drawer'],
    excludeSwipeWhenTargetIn: ['#sidebar'],
    resizer: {
      handleId: 'pin-drawer-resizer',
      cssVar: '--pin-drawer-width',
      widthPrefKey: 'parley.pinDrawerWidth.v3',
      defaultWidthPx: defaultDrawerWidthPx(),
      minWidthPx: 260,
      maxWidthPx: maxDrawerWidthPx,  // getter: tracks the setting live
    },
  });

  // Phone sheet's explicit way out (spec 2026-12-16, E3). Desktop hides it.
  document.getElementById('right-drawer-done')?.addEventListener('click', (e) => {
    e.stopPropagation();
    drawerHost?.close();
  });

  // Open-document hotkeys (⌘⇧1…9) need the host and the doc module.
  if (docModule) initDocTabs({ host: drawerHost, docModule });

  window.addEventListener('parley:unread-changed', () => refreshCombinedBanner());
  window.addEventListener('parley:pins-changed', () => {
    refreshCountBanner();
    if (isOpen() && activePanel === 'pins') drawerHost?.render();
  });
  window.addEventListener('parley:activity-changed', () => {
    refreshActivityCountBanner();
    if (isOpen() && activePanel === 'activity') drawerHost?.render();
  });
  window.addEventListener('parley:doc-changed', (ev) => {
    const detail = (ev as CustomEvent<{ autoOpen?: boolean; kind?: string }>).detail;
    const autoOpen = !!detail?.autoOpen;
    // A LIVE meeting transcript on a phone does not take the screen
    // (spec 2026-12-16, E3; audit 10-capture-start-autoopens-docs-phone):
    // the shelf there is a full-screen sheet, and starting a recording
    // would bury the recording pill — the one control that matters in
    // that moment — under the transcript's first "recording in progress"
    // note. The doc lands on the shelf with the unread dot instead; every
    // later chunk is the same push, so this holds for the whole meeting.
    // Desktop keeps the side-by-side auto-open.
    const shown = currentDoc();
    if (autoOpen && isPhoneSheet() && shown?.source === 'capture' && isLiveCaptureDoc(shown)
        && !(isOpen() && activePanel === 'doc')) {
      setDocDot(true);
      refreshRailCounts();
      return;
    }
    if (autoOpen) {
      // Agent push (display_doc): the user asked to SEE this — bring the
      // Docs tab up on desktop AND mobile, in the READER (the push just
      // activated the doc; the rail button's list-view aim must not
      // stick here). Hydrate/clear (autoOpen=false) only re-renders in
      // place.
      docModule?.setView('reader');
      drawerHost?.select('doc', { open: true });
      setDocDot(false);
      return;
    }
    // A push that DOESN'T auto-open (SSE ring replay on boot/reconnect
    // carrying a doc newer than what's shown) — mark the rail with the
    // unread dot unless the Docs tab is already in front.
    if (detail?.kind === 'push' && !(isOpen() && activePanel === 'doc')) {
      setDocDot(true);
    }
    if (isOpen() && activePanel === 'doc') drawerHost?.render();
    refreshRailCounts();
  });
  window.addEventListener('parley:pin-error', (ev) => {
    const detail = (ev as CustomEvent<{ message?: string }>).detail;
    showPinStatus(detail?.message || 'Could not update saved messages.');
  });
  // Closing a doc only drops the shelf entry — the file on disk is
  // untouched. The doc panel's own in-flow Undo bar says "Closed …" now
  // (2026-10-22); the floating status here used to shadow the next doc's
  // controls (2026-10-12), so it no longer speaks for doc closes.
  window.addEventListener('parley:doc-removed', () => {
    refreshRailCounts();
  });

  // #doc: links (capture transcript paths linkified in bubbles —
  // util/markdown.ts linkifyCaptureDocs) open the Docs tab on the
  // matching shelf entry.
  document.addEventListener('click', (ev) => {
    const a = (ev.target as HTMLElement | null)?.closest?.('a[href^="#doc:"]');
    if (!a) return;
    ev.preventDefault();
    const captureId = (a.getAttribute('href') || '').slice(5);
    void openCaptureTranscript(captureId);
  });
  // Transcript artifact cards (transcript/reconciler.ts): click or Enter
  // opens the document here. Delegated, and read from the row's dataset,
  // so a card restored from the boot HTML snapshot works too.
  document.addEventListener('click', (ev) => {
    const card = (ev.target as HTMLElement | null)?.closest?.('#transcript .artifact-card');
    const row = card?.closest('.artifact-row') as HTMLElement | null;
    if (!row) return;
    ev.preventDefault();
    const d = row.dataset;
    // A live call is not a document: its card opens the call player
    // (audio, frames, its lines) over the chat, never this drawer.
    if (d.captureKind === 'live-call' && d.captureId) {
      void openCallPlayer(d.captureId, d.title || 'Live call');
      return;
    }
    void openArtifact({
      docId: d.docId || undefined, title: d.title || 'Document', format: d.format || undefined,
      path: d.path || undefined, source: d.source || undefined, captureId: d.captureId || undefined,
      chatId: opts.getViewedChatId?.() || undefined, artifactId: row.getAttribute('data-key') || undefined,
    });
  });
  // Header "Transcript" button (headerTitle.ts) and anything else that
  // wants a meeting's transcript on screen without importing this module.
  window.addEventListener('parley:open-transcript', (ev) => {
    const captureId = (ev as CustomEvent<{ captureId?: string }>).detail?.captureId;
    if (captureId) void openCaptureTranscript(captureId);
  });

  refreshCountBanner();
  refreshActivityCountBanner();
  log('[pin-drawer] initialized');
}
