// Right drawer tab memory — the pure rules behind which tab the drawer
// shows (2026-12-25 redesign: no rail; one header toggle; a tab row
// inside the panel). Kept DOM-free so the rules are unit-tested.
//
//   • The drawer reopens on the tab it was closed on (remembered per
//     device across reloads).
//   • EXCEPT the plain toggle (header button / its hotkey): while
//     something needs the user (a pending approval) it opens on the
//     attention tab, because that is why the button is flagged.
//   • "Go to tab" keys (⌘1/2/3, ⌘⇧P, ⌘⇧E) are not toggles: with that tab
//     already on screen they leave the drawer as it is.

/** The tab a plain toggle opens on. */
export function tabToOpenOn(opts: {
  remembered: string;
  attentionTab: string | null;
  attentionPending: boolean;
  tabs: readonly string[];
}): string {
  if (opts.attentionPending && opts.attentionTab && opts.tabs.includes(opts.attentionTab)) return opts.attentionTab;
  if (opts.tabs.includes(opts.remembered)) return opts.remembered;
  return opts.tabs[0] ?? opts.remembered;
}

/** A stored tab id, validated against the tabs that exist now (a stored
 *  id from an older build, or garbage, falls back). */
export function restoreRememberedTab(stored: string | null | undefined, tabs: readonly string[], fallback: string): string {
  if (stored && tabs.includes(stored)) return stored;
  return tabs.includes(fallback) ? fallback : (tabs[0] ?? fallback);
}

/** What a "go to tab" press does (tab click, ⌘1/2/3, ⌘⇧P/⌘⇧E):
 *  - 'select': another tab is showing, or the drawer is closed → switch
 *    to the target and open;
 *  - 'root': the target is already showing but on a sub-view (the
 *    Documents tab with a reader open) → back to that tab's root (the
 *    list), drawer stays open;
 *  - 'none': the target is already showing at its root (go-to never
 *    closes). `atRoot` defaults to true for tabs without sub-views. */
export function goToAction(opts: { open: boolean; activeTab: string; target: string; atRoot?: boolean }): 'none' | 'select' | 'root' {
  if (!opts.open || opts.activeTab !== opts.target) return 'select';
  return opts.atRoot === false ? 'root' : 'none';
}

/** Roving focus across a tablist (WAI-ARIA tabs pattern): the index the
 *  key moves to, or null when the key is not a tab-navigation key.
 *  Left/Right wrap; Home/End jump to the ends. */
export function nextTabIndex(current: number, key: string, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowRight': return (current + 1 + count) % count;
    case 'ArrowLeft': return (current - 1 + count) % count;
    case 'Home': return 0;
    case 'End': return count - 1;
    default: return null;
  }
}
