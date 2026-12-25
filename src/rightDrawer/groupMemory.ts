// Documents list group memory (2026-12-25): each group — Open, Recently
// closed, Recently Deleted — is collapsible, and its state is remembered
// per device. A convenience only: storage may be missing or throw
// (private mode, blocked site data), and the list then renders with the
// defaults.

export type DocGroup = 'open' | 'closed' | 'deleted';

/** Defaults: Open and Recently closed expanded; Recently Deleted
 *  collapsed (a trash drawer, as it always was). */
export const GROUP_DEFAULTS: Readonly<Record<DocGroup, boolean>> = { open: true, closed: true, deleted: false };

const KEY = (g: DocGroup) => `parley.docs.group.${g}`;

/** A stored value → expanded? ('1' / '0'; anything else → the default). Pure. */
export function parseGroupState(raw: string | null | undefined, fallback: boolean): boolean {
  if (raw === '1') return true;
  if (raw === '0') return false;
  return fallback;
}

export function groupExpanded(g: DocGroup): boolean {
  let raw: string | null = null;
  try { raw = localStorage.getItem(KEY(g)); } catch { /* no storage */ }
  return parseGroupState(raw, GROUP_DEFAULTS[g]);
}

export function setGroupExpanded(g: DocGroup, expanded: boolean): void {
  try { localStorage.setItem(KEY(g), expanded ? '1' : '0'); } catch { /* convenience only */ }
}
