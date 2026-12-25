import { createDrawer, type DrawerHandle } from '../Drawer.ts';
import { goToAction, nextTabIndex, restoreRememberedTab, tabToOpenOn } from './tabMemory.ts';

/** The drawer header's shared Clear button, as each module sees it. A
 *  module writes what IT wants (hidden / label / aria) at any time — even
 *  while another module is on screen (pins re-renders on every session
 *  list reload) — and the host applies only the ACTIVE module's wishes to
 *  the real button. Regression (CAP, two pinned messages): the Pins
 *  module's background re-render un-hid "Clear" over a doc reader. */
export interface ClearButtonFacade {
  hidden: boolean;
  textContent: string;
  setAttribute(name: string, value: string): void;
}

export interface RightDrawerModuleContext {
  clearButton: ClearButtonFacade | null;
  isOpen: () => boolean;
  open: () => void;
  close: () => void;
  render: () => void;
}

export interface RightDrawerModule {
  id: string;
  title: string;
  panel: HTMLElement;
  toggleIds: string[];
  render(ctx: RightDrawerModuleContext): void;
  /** Inventory — how many things live in this panel (pinned messages,
   *  open artifacts). Shown muted inside the panel TITLE ("Saved · 2")
   *  and, where the tab's markup carries a `.right-drawer-tab-count`
   *  slot, muted inside the TAB LABEL ("Saved 2") — never on an icon: a
   *  number on an icon reads as an attention badge, and the field summed
   *  "2" + "10" into the app badge's "12" (2026-11-23). The header toggle
   *  carries attention only (pending approvals). */
  count?: () => number;
  onClear?: (ctx: RightDrawerModuleContext) => void;
  onSelect?: (ctx: RightDrawerModuleContext) => void;
  /** Modules with a sub-view (Documents: the reader over the list) say
   *  whether they show their root, and return to it. "Go to" on the
   *  showing tab in a sub-view goes back to the root (tabMemory.ts).
   *  Absent = no sub-views (Saved, Activity). */
  isAtRoot?: () => boolean;
  toRoot?: () => void;
}

export interface RightDrawerHostOptions {
  drawerId: string;
  titleEl: HTMLElement | null;
  clearButton: HTMLElement | null;
  defaultModuleId: string;
  modules: RightDrawerModule[];
  bodyClass: string;
  prefKey: string;
  /** Plain open/close toggles for the drawer CHROME (the header's
   *  #btn-right-drawer, on every width since the rail went, 2026-12-25)
   *  — no module-switch semantics: the drawer opens at its remembered
   *  tab, or on `attention.moduleId` while `attention.pending()` (see
   *  tabMemory.ts). They carry aria-expanded and a `.pressed` class
   *  while the drawer is open. Also routed into createDrawer's
   *  toggleIds so Drawer.ts owns the wiring: its listener
   *  stopPropagation()s (the tap can't be counted as "outside" and
   *  close-then-reopen the drawer) and registers the id in the drawers
   *  registry, so SIBLING drawers' click-outside handlers exempt it
   *  too (tapping it while the sidebar is open must not auto-close
   *  the sidebar — see the registry comment in Drawer.ts). */
  chromeToggleIds?: string[];
  excludeSwipeWhenTargetIn?: string[];
  /** The module a plain toggle opens on while something needs the user. */
  attention?: { moduleId: string; pending: () => boolean };
  /** localStorage key remembering the last-shown tab across reloads
   *  (per device; a convenience, so failures are ignored). */
  tabPrefKey?: string;
  /** Desktop clip-reveal origin (Drawer.ts railPx): 0 = no rail. */
  railPx?: number;
  resizer?: {
    handleId: string;
    cssVar: string;
    widthPrefKey: string;
    defaultWidthPx: number;
    minWidthPx: number;
    // Function form lets the ceiling track a live setting (panelMaxWidthPct)
    // without a reload; passed straight through to createDrawer's resizer.
    maxWidthPx: number | (() => number);
  };
}

export interface RightDrawerHost {
  isOpen(): boolean;
  open(): void;
  close(): void;
  /** The header toggle's action: close if open; otherwise open on the
   *  remembered tab, or on the attention module while it is pending. */
  toggle(): void;
  /** "Go to tab": switch to the module and open the drawer; with that
   *  module already on screen, nothing happens (never closes). */
  goTo(moduleId: string): void;
  activeModuleId(): string;
  select(moduleId: string, opts?: { open?: boolean }): void;
  render(): void;
  /** Re-render only the title (inventory count) — cheaper than render()
   *  when a pin or artifact changed while the panel is not on screen. */
  refreshTitle(): void;
}

export function createRightDrawerHost(opts: RightDrawerHostOptions): RightDrawerHost {
  const modules = new Map(opts.modules.map((m) => [m.id, m]));
  const tabIds = opts.modules.map((m) => m.id);
  let storedTab: string | null = null;
  if (opts.tabPrefKey) { try { storedTab = localStorage.getItem(opts.tabPrefKey); } catch { /* private mode */ } }
  let activeId = restoreRememberedTab(storedTab, tabIds, opts.defaultModuleId);
  let chrome: DrawerHandle | null = null;

  const host: RightDrawerHost = {
    isOpen: () => !!chrome?.isOpen(),
    open: () => { chrome?.open(); },
    close: () => { chrome?.close(); },
    toggle: () => {
      if (host.isOpen()) { host.close(); return; }
      const target = tabToOpenOn({
        remembered: activeId,
        attentionTab: opts.attention?.moduleId ?? null,
        attentionPending: !!opts.attention?.pending(),
        tabs: tabIds,
      });
      if (target !== activeId) host.select(target);
      host.open();
    },
    goTo: (moduleId) => {
      const mod = modules.get(moduleId);
      if (!mod) return;
      const action = goToAction({ open: host.isOpen(), activeTab: activeId, target: moduleId, atRoot: mod.isAtRoot ? mod.isAtRoot() : true });
      if (action === 'none') return;
      if (action === 'root') {
        mod.toRoot?.();
        host.render();
        // The sub-view's controls just left the DOM; if focus went with
        // them, put it on the tab (never leave it on <body>). Focus that
        // is elsewhere (the composer) stays where it is.
        const a = document.activeElement as HTMLElement | null;
        if (!a || a === document.body || !a.isConnected) {
          const tab = mod.toggleIds.map((id) => document.getElementById(id)).find(Boolean);
          tab?.focus();
        }
        return;
      }
      host.select(moduleId, { open: true });
    },
    activeModuleId: () => activeId,
    select: (moduleId, selectOpts = {}) => {
      const mod = modules.get(moduleId);
      if (!mod) return;
      activeId = moduleId;
      if (opts.tabPrefKey) { try { localStorage.setItem(opts.tabPrefKey, moduleId); } catch { /* convenience only */ } }
      renderTitle(mod);
      for (const candidate of opts.modules) {
        const selected = candidate.id === moduleId;
        candidate.panel.hidden = !selected;
        for (const toggleId of candidate.toggleIds) {
          const btn = document.getElementById(toggleId);
          if (!btn) continue;
          btn.classList.toggle('active', selected);
          btn.setAttribute('aria-selected', selected ? 'true' : 'false');
          // Roving tabindex (WAI-ARIA tabs): only the selected tab is in
          // the Tab order; arrow keys move between them (below).
          btn.tabIndex = selected ? 0 : -1;
        }
      }
      applyClear(moduleId);
      mod.onSelect?.(ctxOf(moduleId));
      host.render();
      if (selectOpts.open) host.open();
    },
    render: () => {
      const mod = modules.get(activeId);
      if (!mod) return;
      renderTitle(mod);
      mod.render(ctxOf(activeId));
    },
    refreshTitle: () => {
      const mod = modules.get(activeId);
      if (mod) renderTitle(mod);
    },
  };

  /** Muted inventory in each tab label that has a slot for it (Saved);
   *  every module, not just the active one — the Saved count must be
   *  right while Documents is on screen. */
  function renderTabCounts(): void {
    for (const mod of opts.modules) {
      if (!mod.count) continue;
      const n = mod.count();
      for (const toggleId of mod.toggleIds) {
        const slot = document.getElementById(toggleId)?.querySelector<HTMLElement>('.right-drawer-tab-count');
        if (!slot) continue;
        slot.hidden = n <= 0;
        slot.textContent = n > 0 ? (n > 99 ? '99+' : String(n)) : '';
      }
    }
  }

  function renderTitle(mod: RightDrawerModule): void {
    renderTabCounts();
    const el = opts.titleEl;
    if (!el) return;
    el.textContent = mod.title;
    const n = mod.count ? mod.count() : 0;
    if (n > 0) {
      const count = document.createElement('span');
      count.className = 'pin-drawer-title-count';
      count.textContent = ` · ${n > 99 ? '99+' : n}`;   // real space: the title reads "Saved · 2" to screen readers too
      el.appendChild(count);
    }
  }

  // Per-module Clear-button state; the real button mirrors the active one.
  interface ClearState { hidden: boolean; text: string; attrs: Record<string, string> }
  const clearStates = new Map<string, ClearState>();
  const applyClear = (moduleId: string) => {
    const btn = opts.clearButton;
    if (!btn) return;
    const st = clearStates.get(moduleId);
    if (!st) { btn.hidden = true; return; }
    btn.hidden = st.hidden;
    btn.textContent = st.text;
    for (const [k, v] of Object.entries(st.attrs)) btn.setAttribute(k, v);
  };
  const clearFacadeFor = (moduleId: string): ClearButtonFacade | null => {
    if (!opts.clearButton) return null;
    const st: ClearState = { hidden: true, text: 'Clear', attrs: {} };
    clearStates.set(moduleId, st);
    return {
      get hidden() { return st.hidden; },
      set hidden(v: boolean) { st.hidden = !!v; if (activeId === moduleId) applyClear(moduleId); },
      get textContent() { return st.text; },
      set textContent(v: string) { st.text = String(v ?? ''); if (activeId === moduleId) applyClear(moduleId); },
      setAttribute(name: string, value: string) { st.attrs[name] = value; if (activeId === moduleId) applyClear(moduleId); },
    };
  };
  const ctxFor = (moduleId: string): RightDrawerModuleContext => ({
    clearButton: clearFacadeFor(moduleId),
    isOpen: host.isOpen,
    open: host.open,
    close: host.close,
    render: host.render,
  });
  const ctxByModule = new Map<string, RightDrawerModuleContext>(opts.modules.map((m) => [m.id, ctxFor(m.id)]));
  const ctxOf = (moduleId: string): RightDrawerModuleContext => ctxByModule.get(moduleId) ?? ctxFor(moduleId);

  chrome = createDrawer({
    id: opts.drawerId,
    side: 'right',
    bodyClass: opts.bodyClass,
    prefKey: opts.prefKey,
    // Module toggles get capture-phase switch semantics below; chrome
    // toggles keep Drawer.ts's generic open/close-at-last-active-tab.
    // Both lists must be in createDrawer's toggleIds for the
    // click-outside exemptions (ours AND sibling drawers').
    toggleIds: [
      ...opts.modules.flatMap((m) => m.toggleIds),
      ...(opts.chromeToggleIds || []),
    ],
    excludeSwipeWhenTargetIn: opts.excludeSwipeWhenTargetIn || [],
    railPx: opts.railPx,
    resizer: opts.resizer,
    onOpen: () => { syncChromeToggles(true); host.render(); },
    onClose: () => syncChromeToggles(false),
  });

  function syncChromeToggles(open: boolean): void {
    for (const id of opts.chromeToggleIds || []) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.classList.toggle('pressed', open);
    }
  }
  syncChromeToggles(host.isOpen());

  // Chrome toggles: capture-phase override of Drawer.ts's generic toggle
  // so the attention rule applies (host.toggle). They stay in
  // createDrawer's toggleIds for the click-outside exemptions.
  for (const id of opts.chromeToggleIds || []) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.setAttribute('aria-controls', opts.drawerId);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      host.toggle();
    }, true);
  }

  // Tabs: the segmented row inside the panel (desktop and phone alike,
  // since the rail went, 2026-12-25). A tab is "go to", never a toggle:
  // the selected tab stays selected; the header toggle (or Done / swipe
  // on a phone) closes the drawer.
  const tabButtons: HTMLElement[] = [];
  for (const mod of opts.modules) {
    for (const toggleId of mod.toggleIds) {
      const btn = document.getElementById(toggleId);
      if (!btn) continue;
      tabButtons.push(btn);
      if (mod.panel.id) btn.setAttribute('aria-controls', mod.panel.id);
      mod.panel.setAttribute('role', 'tabpanel');
      if (btn.id) mod.panel.setAttribute('aria-labelledby', btn.id);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
        host.goTo(mod.id);
      }, true);
    }
  }
  // Arrow keys move between tabs (automatic activation: the focused tab
  // is shown). Routed through click() so per-module click aims (the
  // Documents tab's list view) run exactly as for a pointer.
  const tablist = tabButtons[0]?.closest<HTMLElement>('[role="tablist"]');
  tablist?.addEventListener('keydown', (e) => {
    const ordered = Array.from(tablist.querySelectorAll<HTMLElement>('[role="tab"]')).filter((b) => tabButtons.includes(b));
    const current = ordered.indexOf(document.activeElement as HTMLElement);
    if (current < 0) return;
    const next = nextTabIndex(current, e.key, ordered.length);
    if (next === null) return;
    e.preventDefault();
    ordered[next].focus();
    ordered[next].click();
  });

  opts.clearButton?.addEventListener('click', () => {
    modules.get(activeId)?.onClear?.(ctxOf(activeId));
  });

  host.select(activeId);
  return host;
}
