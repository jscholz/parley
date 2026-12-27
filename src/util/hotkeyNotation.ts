/**
 * @fileoverview One notation for keyboard shortcuts, in the platform's own
 * convention (spec H1, 2026-12-16): Apple hosts read ⌘⇧C; everything else
 * reads Ctrl+Shift+C. Never "Win" — the global hotkey dispatcher (main.ts)
 * accepts Ctrl for every binding stored as "Cmd+…", so Ctrl is what the
 * user actually presses off a Mac.
 *
 * Bindings are stored as "Cmd+Shift+C" strings (src/settingsSchema.ts);
 * every tooltip, hint, menu and the shortcuts dialog formats them here.
 */

/** True on macOS / iOS / iPadOS. `platform` is injectable for tests. */
export function isApplePlatform(platform?: string): boolean {
  const p = platform ?? (typeof navigator !== 'undefined' ? (navigator.platform || navigator.userAgent || '') : '');
  return /Mac|iPhone|iPad|iPod/i.test(p);
}

const NAMED: Record<string, { mac: string; other: string }> = {
  enter: { mac: '⏎', other: 'Enter' },
  return: { mac: '⏎', other: 'Enter' },
  esc: { mac: 'Esc', other: 'Esc' },
  escape: { mac: 'Esc', other: 'Esc' },
  space: { mac: 'Space', other: 'Space' },
  tab: { mac: 'Tab', other: 'Tab' },
  backspace: { mac: '⌫', other: 'Backspace' },
  delete: { mac: '⌦', other: 'Delete' },
  arrowup: { mac: '↑', other: '↑' }, up: { mac: '↑', other: '↑' },
  arrowdown: { mac: '↓', other: '↓' }, down: { mac: '↓', other: '↓' },
  arrowleft: { mac: '←', other: '←' }, left: { mac: '←', other: '←' },
  arrowright: { mac: '→', other: '→' }, right: { mac: '→', other: '→' },
};

/** "Cmd+Shift+C" → "⌘⇧C" on Apple hosts, "Ctrl+Shift+C" elsewhere.
 *  Case-insensitive input. "Cmd" and "Ctrl" both read Ctrl off Apple
 *  (and are de-duplicated, so "Cmd+Ctrl+K" does not print Ctrl twice).
 *  Single characters are upper-cased; named keys use the table above.
 *  `apple` is injectable for tests. */
export function formatHotkey(combo: string, apple: boolean = isApplePlatform()): string {
  if (!combo) return '';
  const parts = combo.split('+').map(p => p.trim()).filter(Boolean);
  // A lone "+" key ("Cmd++") splits to an empty tail; keep it.
  if (/\+\s*\+$/.test(combo) || combo.trim() === '+') parts.push('+');
  const mods: string[] = [];
  let key = '';
  const addMod = (m: string) => { if (!mods.includes(m)) mods.push(m); };
  for (const raw of parts) {
    const p = raw.toLowerCase();
    if (p === 'cmd' || p === 'meta' || p === 'super' || p === 'command') addMod(apple ? '⌘' : 'Ctrl');
    else if (p === 'ctrl' || p === 'control') addMod(apple ? '⌃' : 'Ctrl');
    else if (p === 'alt' || p === 'option' || p === 'opt') addMod(apple ? '⌥' : 'Alt');
    else if (p === 'shift') addMod(apple ? '⇧' : 'Shift');
    else {
      const named = NAMED[p];
      key = named ? (apple ? named.mac : named.other) : (raw.length === 1 ? raw.toUpperCase() : raw);
    }
  }
  // Apple hosts keep the binding's own modifier order ("Cmd+Shift" →
  // ⌘⇧, the app's long-standing tooltip form), glyphs run together.
  if (apple) return mods.join('') + key;
  const order = ['Ctrl', 'Alt', 'Shift'];
  mods.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return [...mods, key].filter(Boolean).join('+');
}

/** "Label · ⌘⇧C" (or just "Label" when there is no binding). */
export function withHotkey(label: string, combo: string, apple?: boolean): string {
  const k = formatHotkey(combo, apple);
  return k ? `${label} · ${k}` : label;
}
