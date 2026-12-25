// Open-document hotkeys — ⌘⌥1…9 (the configurable hotkeyDocTabs
// prefix) select an open document by its position in the ONE tab order
// (docStore.tabOrderDocs: insertion order, drag-reorderable from the
// Documents list). The per-document rail tabs that used to live here
// went with the rail (2026-12-25): the Documents tab's list now shows
// the open documents first, each with this same position's key hint
// (docTabHint), and its rows carry open / close / drag-reorder.
//
// Semantics are unchanged from the rail tabs: the key selects that doc
// and opens its reader; pressing the key of the doc already being read
// (drawer open, reader in front) closes the drawer.

import type { RightDrawerHost } from './host.ts';
import * as settings from '../settings.ts';
import type { DocModule } from './modules/doc.ts';
import { currentDoc, selectDoc, tabOrderDocs } from './docStore.ts';

let hostRef: RightDrawerHost | null = null;
let docModuleRef: DocModule | null = null;

/** The fixed "go to tab" keys (⌘1 / ⌘2 / ⌘3 → Documents / Saved /
 *  Activity, main.ts) own bare-⌘ digits 1–3. The old bare-⌘ default
 *  migrates to ⌘⌥ (settings.migrateDocTabsPrefix), but a bare prefix the
 *  user recorded (e.g. Ctrl+1) is kept and loses positions 1–3 to the
 *  tab keys; its hints are suppressed there so the list never shows a
 *  key that does something else. */
export const DRAWER_TAB_DIGITS = 3;

function prefixMods(): string[] {
  const combo = String((settings.get() as any).hotkeyDocTabs || '');
  return combo.split('+').map(x => x.trim().toLowerCase()).filter(x => x && !/^\d$/.test(x));
}

/** True when the configured prefix is bare Cmd/Ctrl, so digits 1–3 are
 *  the drawer's go-to-tab keys rather than documents. */
export function docPrefixIsBareCmd(): boolean {
  const mods = prefixMods();
  return mods.length > 0 && !mods.includes('shift') && !mods.includes('alt')
    && mods.every(m => m === 'cmd' || m === 'meta' || m === 'ctrl');
}

/** Select the doc at tab position `index` (0 = first) and open its
 *  reader. False when no doc exists there, so the dispatcher leaves the
 *  keystroke to the browser. */
export function selectDocTab(index: number): boolean {
  const doc = tabOrderDocs()[index];
  if (!doc || !hostRef || !docModuleRef) return false;
  const host = hostRef;
  const docMod = docModuleRef;
  const isFront = host.isOpen()
    && host.activeModuleId() === 'doc'
    && docMod.getView() === 'reader'
    && currentDoc()?.id === doc.id;
  if (isFront) {
    host.close();
    return true;
  }
  selectDoc(doc.id);
  docMod.setView('reader');
  host.select('doc', { open: true });
  return true;
}

/** Key hint for list position `index` ("⌘⌥2"), or '' past nine, with
 *  the prefix disabled, or where a fixed go-to-tab key shadows it.
 *  Platform picture only: the dispatcher accepts Cmd OR Ctrl either way
 *  (main.ts's cross-platform rule). Read per render, so a rebind in
 *  Settings shows on the next paint. */
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');
export function docTabHint(index: number): string {
  if (index < 0 || index >= 9) return '';
  const mods = prefixMods();
  if (!mods.length) return '';
  if (docPrefixIsBareCmd() && index < DRAWER_TAB_DIGITS) return '';
  const glyph = (m: string): string => {
    if (m === 'cmd' || m === 'meta') return IS_MAC ? '⌘' : 'Ctrl+';
    if (m === 'ctrl') return IS_MAC ? '⌃' : 'Ctrl+';
    if (m === 'alt') return IS_MAC ? '⌥' : 'Alt+';
    if (m === 'shift') return IS_MAC ? '⇧' : 'Shift+';
    return '';
  };
  return mods.map(glyph).join('') + String(index + 1);
}

export function initDocTabs(opts: { host: RightDrawerHost; docModule: DocModule }): void {
  hostRef = opts.host;
  docModuleRef = opts.docModule;
}
