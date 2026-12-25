/**
 * @fileoverview Unified drawer chrome — single parameterized module
 * that owns the open/close lifecycle, swipe gesture, edge resizer,
 * click-outside-to-close, Escape-to-close, body class, .front
 * z-index swap, and persistence for BOTH the left session drawer
 * and the right pin drawer.
 *
 * Why this exists: each behavior used to live in its own bolt-on
 * module (sidebarSwipe, sidebarResize, sidebarToggleClick,
 * pinDrawerSwipe, pinDrawerCloseTap, ...) and the two drawers
 * gradually drifted. Refactor consolidates the chrome here so the
 * two drawers have guaranteed-identical behavior; only the
 * DOM-content of each drawer's panes is drawer-specific.
 *
 * What lives OUTSIDE this module:
 *   • The HTML structure of each drawer (rail / content panes).
 *   • Per-drawer content (session list, pin list).
 *   • Per-row interactions inside the content (3-dots menus,
 *     filter input, jump-to-context icon, etc.).
 *   • CSS — class names + variable names are passed in.
 *
 * Caller contract: provide DOM ids + names; receive a handle with
 * open/close/toggle/isOpen. Drawer manages its own listeners and
 * mutates state via the handle methods or in response to UI events.
 */

import { diag } from './util/log.ts';
import { encodeWidth, decodeWidth } from './util/panelWidth.ts';
import { initDrawerSwipe } from './drawerSwipe.ts';

const MOBILE_BREAKPOINT_PX = 700;

export interface DrawerConfig {
  /** Element id of the drawer (e.g. 'sidebar' or 'pin-drawer'). */
  id: string;
  side: 'left' | 'right';
  /** Body class applied when expanded (drives padding shift, etc). */
  bodyClass: string;
  /** Desktop only: on OPEN, let the panel start moving first and shift the
   *  page (bodyClass → body padding) this many ms later — 0 = one frame
   *  later — gliding the content with glideSelector. The shift re-wraps the
   *  whole transcript once; doing it in the click frame, with the list work,
   *  delayed the panel's start by ~100 ms on a long session (field
   *  2026-10-28, "clunky"). */
  deferBodyShiftMs?: number;
  /** Elements that glide (FLIP) from their old to their new position when
   *  the deferred shift lands — each by its OWN measured offset, so a
   *  centred column moves by half the shift and right-aligned items don't
   *  move at all (a uniform translate made them wobble). */
  glideSelector?: string;
  /** localStorage key for the desktop expanded-state preference. */
  prefKey: string;
  /** Toggle button ids — any of these click toggles the drawer.
   *  Typically the in-rail toggle + a mobile-only toolbar mirror. */
  toggleIds?: string[];
  /** Selectors to bail on at swipe pointerdown — the other drawer
   *  + any future "owns horizontal motion" zones. */
  excludeSwipeWhenTargetIn?: string[];
  /** Resize-handle config (optional). When provided the chrome wires
   *  pointerdrag → CSS variable → persisted width. */
  resizer?: {
    handleId: string;
    cssVar: string;                  // '--sidebar-width' | '--pin-drawer-width'
    widthPrefKey: string;
    defaultWidthPx: number;
    minWidthPx: number;
    // A function so the ceiling can track a live setting (panelMaxWidthPct)
    // without a reload — it's re-read on every clamp.
    maxWidthPx: number | (() => number);
  };
  /** Desktop width the panel keeps while collapsed — the slide reveals
   *  and covers only what lies beyond it. 48 = the left sidebar's rail
   *  (default); 0 = no rail (the right drawer since 2026-12-25). */
  railPx?: number;
  /** Optional hooks for caller-side side effects (refresh data on
   *  open, repaint adjacent widgets, etc). */
  onOpen?: () => void;
  onClose?: () => void;
}

export interface DrawerHandle {
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
}

/** Map of created drawers by id. Used to bring siblings into the
 *  background when one comes to .front, giving "most-recently-opened
 *  on top" semantics. Also stores toggleIds so each drawer's
 *  click-outside-to-close exempts other drawers' toggle buttons
 *  (without this, tapping the pin-drawer toggle while the sidebar
 *  is open auto-closes the sidebar — without this, tapping a sibling's
 *  toggle while the sidebar is open would auto-close the sidebar). */
const drawers = new Map<string, {
  el: HTMLElement;
  handle: DrawerHandle;
  toggleIds: string[];
}>();

export function createDrawer(cfg: DrawerConfig): DrawerHandle | null {
  const drawer = document.getElementById(cfg.id);
  if (!drawer) {
    diag(`[drawer:${cfg.id}] element missing — skipping init`);
    return null;
  }

  // Logical open state. During a close the `expanded` class stays on until
  // the slide finishes (the panel keeps its width while it is uncovered /
  // covered), so the class alone would lie for ~180 ms.
  let open = drawer.classList.contains('expanded');
  const isOpen = () => open;

  // ── Flat slide (2026-11-05) ────────────────────────────────────────
  // Field: drawer transitions stuttered. The slide used to be a `width` transition: every one
  // of its ~18 frames re-laid-out and repainted the page (the trace on
  // Design Materials: Layout 72 ms + Paint 53 ms per open, scaling with
  // the session). Now the panel takes its final width at once — ONE
  // layout, ONE paint — and the reveal is a composited clip-path
  // animation that uncovers it from the rail, which looks the same and
  // costs the same on every machine. Phones keep their transform overlay.
  const RAIL_PX = cfg.railPx ?? 48;
  const SLIDE_MS = 180;
  let slideEnd: number | null = null;
  const clearSlide = () => {
    if (slideEnd !== null) { window.clearTimeout(slideEnd); slideEnd = null; }
    drawer.style.removeProperty('clip-path');
    drawer.style.removeProperty('transition');
    drawer.style.removeProperty('will-change');
  };
  const inset = (hiddenPx: number) => (cfg.side === 'right' ? `inset(0 0 0 ${hiddenPx}px)` : `inset(0 ${hiddenPx}px 0 0)`);
  /** Animate the reveal/cover of the part beyond the rail; `after` runs
   *  when it has finished (or at once when not animating). */
  const slide = (reveal: boolean, after?: () => void) => {
    clearSlide();
    const hidden = Math.max(0, drawer.getBoundingClientRect().width - RAIL_PX);
    if (hidden < 1) { after?.(); return; }
    drawer.style.transition = 'none';
    drawer.style.willChange = 'clip-path';
    drawer.style.clipPath = reveal ? inset(hidden) : inset(0);
    void drawer.offsetWidth;   // commit the start state
    drawer.style.transition = `clip-path ${SLIDE_MS}ms ease`;
    drawer.style.clipPath = reveal ? inset(0) : inset(hidden);
    slideEnd = window.setTimeout(() => { slideEnd = null; clearSlide(); after?.(); }, SLIDE_MS + 40);
  };

  // ── State setters ─────────────────────────────────────────────────
  let shiftTimer: number | null = null;
  /** Apply a page-shifting change (`mutate` toggles the body class) and
   *  glide the page content from where it was: per-element FLIP with
   *  transforms — the shift's one re-layout, then compositor-only frames. */
  const flipShift = (mutate: () => void) => {
    const els = cfg.glideSelector ? Array.from(document.querySelectorAll<HTMLElement>(cfg.glideSelector)) : [];
    const before = els.map((el) => el.getBoundingClientRect().left);
    mutate();
    const moved: Array<{ el: HTMLElement; dx: number }> = [];
    els.forEach((el, i) => {
      const dx = before[i] - el.getBoundingClientRect().left;   // the one re-layout we pay
      if (Math.abs(dx) > 0.5) moved.push({ el, dx });
    });
    if (!moved.length) return;
    for (const { el, dx } of moved) { el.style.transition = 'none'; el.style.transform = `translateX(${dx}px)`; }
    requestAnimationFrame(() => {
      for (const { el } of moved) { el.style.transition = 'transform 180ms ease-out'; el.style.transform = ''; }
      window.setTimeout(() => { for (const { el } of moved) { el.style.removeProperty('transition'); el.style.removeProperty('transform'); } }, 240);
    });
  };
  const shiftBody = () => {
    shiftTimer = null;
    if (!drawer.classList.contains('expanded') || document.body.classList.contains(cfg.bodyClass)) return;
    flipShift(() => document.body.classList.add(cfg.bodyClass));
  };
  const setExpanded = (exp: boolean, immediate = false) => {
    const wasOpen = isOpen();
    open = exp;
    const desktop = window.innerWidth >= MOBILE_BREAKPOINT_PX;
    const animate = !immediate && desktop && exp !== wasOpen;
    if (exp || !animate) {
      drawer.classList.toggle('expanded', exp);
      drawer.classList.toggle('collapsed', !exp);
      if (!animate) clearSlide();
    }
    drawer.setAttribute('aria-expanded', exp ? 'true' : 'false');
    if (animate && exp) slide(true);
    if (animate && !exp) {
      // Keep the expanded width (and the list) while the panel is covered;
      // collapse the classes when the cover has landed on the rail.
      slide(false, () => { if (!open) { drawer.classList.remove('expanded'); drawer.classList.add('collapsed'); } });
    }
    if (shiftTimer !== null) { window.clearTimeout(shiftTimer); shiftTimer = null; }
    const defer = !immediate && exp && !wasOpen && cfg.deferBodyShiftMs !== undefined && desktop;
    const glideClose = !immediate && !exp && wasOpen && !!cfg.glideSelector && desktop;
    if (defer) {
      // 0 = one frame after the panel starts moving: content and panel move
      // together (A/B on Regression: shifting AFTER the slide
      // started faster but popped half-hidden under the panel).
      if (cfg.deferBodyShiftMs === 0) {
        shiftTimer = window.setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(shiftBody)), 0);
      } else shiftTimer = window.setTimeout(shiftBody, cfg.deferBodyShiftMs);
    } else if (glideClose) {
      flipShift(() => document.body.classList.remove(cfg.bodyClass));
    } else document.body.classList.toggle(cfg.bodyClass, exp);
    if (exp) {
      // Take .front so swipe + clicks land on us when both drawers
      // overlap on mobile. Mutually exclusive across the registry.
      drawer.classList.add('front');
      for (const [otherId, other] of drawers) {
        if (otherId !== cfg.id) other.el.classList.remove('front');
      }
    }
    if (window.innerWidth >= MOBILE_BREAKPOINT_PX) {
      try { localStorage.setItem(cfg.prefKey, exp ? '1' : '0'); } catch {}
    }
    if (exp && !wasOpen) cfg.onOpen?.();
    if (!exp && wasOpen) cfg.onClose?.();
  };

  const handle: DrawerHandle = {
    open: () => setExpanded(true),
    close: () => setExpanded(false),
    toggle: () => setExpanded(!isOpen()),
    isOpen,
  };
  drawers.set(cfg.id, { el: drawer, handle, toggleIds: cfg.toggleIds || [] });

  // ── Restore persisted desktop state ──────────────────────────────
  if (window.innerWidth >= MOBILE_BREAKPOINT_PX) {
    try {
      if (localStorage.getItem(cfg.prefKey) === '1') setExpanded(true, true);   // boot restore: no slide/glide
    } catch {}
  }

  // ── Toggle button wiring ─────────────────────────────────────────
  for (const btnId of cfg.toggleIds || []) {
    const btn = document.getElementById(btnId);
    if (!btn) continue;
    btn.addEventListener('click', (e) => {
      // stopPropagation so the same click doesn't count as
      // "outside" by the click-outside-to-close handler.
      e.stopPropagation();
      handle.toggle();
    });
  }

  // ── Swipe (mobile) ───────────────────────────────────────────────
  initDrawerSwipe({
    elementId: cfg.id,
    side: cfg.side,
    defaultWidthPx: cfg.resizer?.defaultWidthPx ?? 300,
    setExpanded,
    isExpanded: isOpen,
    excludeWhenTargetIn: cfg.excludeSwipeWhenTargetIn,
  });

  // ── Click-outside-to-close (mobile only) ─────────────────────────
  // Capture phase so chat-bubble interactive controls calling
  // stopPropagation can't kill the dismiss path. Exemptions:
  //   • the drawer itself
  //   • its toggle buttons (their own onclick handles toggle)
  //   • sibling drawers (their close is their concern)
  document.addEventListener('click', (e) => {
    if (!isOpen()) return;
    if (window.innerWidth >= MOBILE_BREAKPOINT_PX) return;
    const target = e.target as Element | null;
    if (target?.closest?.(`#${cfg.id}`)) return;
    // The full-screen reading view (rightDrawer/docFullscreen.ts) covers
    // the window above every drawer; a tap in it (its tab strip, its
    // close) is not "outside" in any sense the user means (2026-11-03:
    // on a phone the strip collapsed the Docs drawer under the reader).
    if (target?.closest?.('.doc-fullscreen')) return;
    // A chat row's ⋯ menu is portalled to <body> but belongs to the
    // sidebar: picking Pin in it must not close the drawer under it.
    if (target?.closest?.('.sess-menu')) return;
    for (const btnId of cfg.toggleIds || []) {
      if (target?.closest?.(`#${btnId}`)) return;
    }
    // Exempt other drawers' surfaces + their toggle buttons. Without
    // the toggle exemption, tapping a sibling's toggle while WE'RE
    // open would auto-close us mid-action.
    for (const [otherId, other] of drawers) {
      if (otherId === cfg.id) continue;
      if (target?.closest?.(`#${otherId}`)) return;
      for (const btnId of other.toggleIds) {
        if (target?.closest?.(`#${btnId}`)) return;
      }
    }
    handle.close();
  }, true);

  // ── Escape-to-close — intentionally omitted. Esc is
  //    used by the sidebar session selection to deselect rows
  //    (keyboard nav); having it also close the drawer means a single
  //    Esc both deselects AND closes, which is two intentions for one
  //    key. The drawer-close affordances are the X button (mobile) +
  //    swipe-to-close + the toggle button. Esc stays available for
  //    things that NEED it (session-deselect, modal dismiss, etc.).

  // ── Resizer drag (optional, desktop only via CSS — hidden in rail
  //    + mobile states by the same display:none rules) ──────────────
  if (cfg.resizer) initResizer(drawer, cfg.resizer, cfg.side);

  return handle;
}

/** Window-resize work for every panel, coalesced to one pass per frame:
 *  all reads (which may need layout) first, then all writes (each a root
 *  custom property — a whole-document restyle, so never interleaved with
 *  reads). */
const resizeJobs: Array<{ read: () => number | null; write: (w: number) => void }> = [];
let resizePassQueued = false;
function onWindowResized(read: () => number | null, write: (w: number) => void): void {
  resizeJobs.push({ read, write });
  if (resizeJobs.length > 1) return;
  window.addEventListener('resize', () => {
    if (resizePassQueued) return;
    resizePassQueued = true;
    requestAnimationFrame(() => {
      resizePassQueued = false;
      const values = resizeJobs.map((j) => { try { return j.read(); } catch { return null; } });
      resizeJobs.forEach((j, i) => { const v = values[i]; if (v !== null) j.write(v); });
    });
  });
}

function initResizer(
  drawer: HTMLElement,
  cfg: NonNullable<DrawerConfig['resizer']>,
  side: 'left' | 'right',
): void {
  const handleEl = document.getElementById(cfg.handleId);
  if (!handleEl) return;

  const maxWidth = () =>
    typeof cfg.maxWidthPx === 'function' ? cfg.maxWidthPx() : cfg.maxWidthPx;
  const clamp = (w: number) =>
    Math.max(cfg.minWidthPx, Math.min(maxWidth(), Math.round(w)));
  const apply = (w: number) =>
    document.documentElement.style.setProperty(cfg.cssVar, `${clamp(w)}px`);
  // One layout per frame during a drag, however fast the pointer reports.
  let pendingW: number | null = null;
  // Drag timing probe (Regression: panel latency grew with session length): per drag, the frame cost of the
  // width change — forced style+layout right after the write — with the
  // transcript row count, as one diag line the dev relay ships.
  let probe: { frames: number; maxMs: number; sumMs: number } | null = null;
  const applySoon = (w: number) => {
    if (pendingW !== null) { pendingW = w; return; }
    pendingW = w;
    requestAnimationFrame(() => {
      const v = pendingW; pendingW = null;
      if (v === null) return;
      const t0 = performance.now();
      // During a drag only the panel's own inline width changes. Writing the
      // root custom property instead re-styles EVERY element (custom
      // properties inherit) — 11 ms/frame at 853 rows even with the
      // transcript frozen (2026-10-28). The root value is set once on release.
      drawer.style.width = `${clamp(v)}px`;
      void document.body.offsetHeight;          // force the style+layout this frame pays for
      const ms = performance.now() - t0;
      if (probe) { probe.frames++; probe.sumMs += ms; if (ms > probe.maxMs) probe.maxMs = ms; }
    });
  };
  // While dragging, the transcript's offset is frozen (`--…-pad`, read by
  // the body padding rule): only the panel resizes per frame, and the
  // transcript re-wraps ONCE at release. Regression: re-wrapping
  // every frame cost 46 ms/frame (78 max) with 1,097 rows in the DOM.
  // While dragging, nothing the transcript depends on changes: the panel
  // takes an inline width per frame, and the root variable (which the body
  // padding reads) is written once at release. Regression: writing
  // the root variable per frame cost 46 ms/frame (78 max) at 1,097 rows.
  let commitMs = 0;
  const commitWidth = () => {
    const w = parseFloat(drawer.style.width);
    const t0 = performance.now();
    if (Number.isFinite(w)) apply(w);
    drawer.style.removeProperty('width');
    void document.body.offsetHeight;
    commitMs = performance.now() - t0;
  };
  const probeStart = () => { probe = { frames: 0, maxMs: 0, sumMs: 0 }; commitMs = 0; };
  const probeEnd = () => {
    if (!probe || !probe.frames) { probe = null; return; }
    const rows = document.querySelectorAll('#transcript .line').length;
    diag(`[drag] ${cfg.cssVar} ${probe.frames} frames, layout max ${probe.maxMs.toFixed(1)} ms avg ${(probe.sumMs / probe.frames).toFixed(1)} ms, release relayout ${commitMs.toFixed(1)} ms, transcript rows=${rows}`);
    probe = null;
  };
  // Persisted as a share of the viewport (util/panelWidth.ts) so the panel
  // keeps its proportion when the window moves to a different screen.
  const readPersisted = (): number | null => {
    try {
      const n = decodeWidth(localStorage.getItem(cfg.widthPrefKey), window.innerWidth);
      return n === null ? null : clamp(n);
    } catch { return null; }
  };
  const writePersisted = (w: number) => {
    try { localStorage.setItem(cfg.widthPrefKey, encodeWidth(w, window.innerWidth)); } catch {}
  };

  const persisted = readPersisted();
  if (persisted !== null) apply(persisted);
  let dragging = false;
  // The panel is a share of the viewport, so a window resize re-applies it.
  // Once per frame, not once per resize event, with every panel's reads
  // done before any panel's write (onWindowResized below). Regression
  // (responsiveness watch): this handler forced a 57–206 ms layout per
  // resize EVENT in a 950-row chat — each panel wrote a root variable, the
  // next panel's clamp read layout — inside frames of 1.5–4 s while the
  // window was being resized. And nothing is written when the width in px
  // did not change (a clamped panel on a growing window).
  onWindowResized(
    () => (dragging ? null : readPersisted()),
    (w) => {
      const next = `${w}px`;
      if (document.documentElement.style.getPropertyValue(cfg.cssVar) !== next) {
        document.documentElement.style.setProperty(cfg.cssVar, next);
      }
    },
  );

  let startX = 0;
  let startWidth = cfg.defaultWidthPx;

  const onMove = (e: PointerEvent) => {
    if (!dragging) return;
    const delta = e.clientX - startX;
    // LEFT drawer: drag handle is on its RIGHT edge → drag right
    // INCREASES width (delta > 0 → wider).
    // RIGHT drawer: drag handle is on its LEFT edge → drag right
    // DECREASES width (delta > 0 → narrower).
    const signedDelta = side === 'left' ? delta : -delta;
    applySoon(startWidth + signedDelta);
  };

  const onUp = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    handleEl.classList.remove('dragging');
    document.body.classList.remove(`${cfg.handleId}-active`);
    handleEl.releasePointerCapture?.(e.pointerId);
    if (pendingW !== null) { drawer.style.width = `${clamp(pendingW)}px`; pendingW = null; }   // the last frame may still be queued
    commitWidth();
    probeEnd();
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    const current = parseInt(
      getComputedStyle(document.documentElement).getPropertyValue(cfg.cssVar),
      10,
    );
    if (Number.isFinite(current)) writePersisted(clamp(current));
  };

  handleEl.addEventListener('pointerdown', (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    dragging = true;
    startX = e.clientX;
    startWidth = drawer.getBoundingClientRect().width || cfg.defaultWidthPx;
    handleEl.classList.add('dragging');
    document.body.classList.add(`${cfg.handleId}-active`);
    probeStart();
    handleEl.setPointerCapture?.(e.pointerId);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  // Double-click resets to the default.
  handleEl.addEventListener('dblclick', (e) => {
    e.preventDefault();
    apply(cfg.defaultWidthPx);
    writePersisted(cfg.defaultWidthPx);
  });

  // When the max-width setting changes, re-clamp any persisted/live width so
  // a drawer wider than a freshly-lowered ceiling snaps back immediately
  // (raising the ceiling is a no-op here — clamp only shrinks). Guard: only
  // touch the width if one is actually set, so we don't force the CSS default
  // onto a drawer the user never resized.
  window.addEventListener('parley:panel-max-width-changed', () => {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue(cfg.cssVar).trim();
    const current = parseInt(raw, 10);
    if (!Number.isFinite(current)) return;
    const clamped = clamp(current);
    if (clamped !== current) { apply(clamped); writePersisted(clamped); }
  });
}
