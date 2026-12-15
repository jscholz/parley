/**
 * Markdown helpers for the composer (2026-12-14): a plain textarea that
 * writes markdown for you — no rich-text editor.
 *
 *  - ⌘/Ctrl+B, ⌘/Ctrl+I, ⌘/Ctrl+E wrap the selection in **, _ or ` (again to
 *    unwrap); with nothing selected they insert the pair and put the caret
 *    between.
 *  - A newline (Shift+Enter, or Enter where Enter does not send) on a list
 *    or numbered-list line starts the next item; on an EMPTY item it ends the
 *    list instead. Quote lines (`> `) do NOT continue: a quote is followed by
 *    the reply to it, as plain text (composerQuotes.ts draws them).
 *  - Pasting a single URL over selected text makes it a link: [text](url).
 *
 * The keyboard path only reacts to these exact keys, and does its work only
 * then: nothing runs per keystroke (the composer's typing-lag history).
 * The pure functions below are what the tests pin; `install` wires them.
 */

export type Edit = { text: string; selStart: number; selEnd: number };

const MARKERS: Record<string, string> = { b: '**', i: '_', e: '`' };

/** Wrap (or unwrap) value[start, end) in `marker`. Returns the replacement for
 *  that range and the selection to leave, relative to `start`. */
export function wrapSelection(value: string, start: number, end: number, marker: string): Edit & { from: number; to: number } {
  const sel = value.slice(start, end);
  const m = marker.length;
  // Already wrapped, with the markers just outside the selection: unwrap.
  if (value.slice(start - m, start) === marker && value.slice(end, end + m) === marker) {
    return { from: start - m, to: end + m, text: sel, selStart: 0, selEnd: sel.length };
  }
  // The selection itself includes the markers: unwrap.
  if (sel.length >= 2 * m && sel.startsWith(marker) && sel.endsWith(marker)) {
    const inner = sel.slice(m, sel.length - m);
    return { from: start, to: end, text: inner, selStart: 0, selEnd: inner.length };
  }
  return { from: start, to: end, text: marker + sel + marker, selStart: m, selEnd: m + sel.length };
}

const LIST = /^(\s*)(?:([-*+])|(\d+)([.)]))\s(.*)$/;

/** What a newline at `caret` should do on the current line. null = an ordinary
 *  newline. Otherwise the replacement for value[from, caret). */
export function continueList(value: string, caret: number): { from: number; text: string } | null {
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
  const lineEndIdx = value.indexOf('\n', caret);
  const line = value.slice(lineStart, lineEndIdx === -1 ? value.length : lineEndIdx);
  if (caret - lineStart < line.length) return null;   // only at the end of the line
  const m = LIST.exec(line);
  if (!m) return null;
  const [, indent, bullet, num, delim, rest] = m;
  if (!rest.trim()) {
    // An empty item ends the list: drop its marker, leave an empty line.
    return { from: lineStart, text: '' };
  }
  const next = bullet ? `${bullet} ` : `${Number(num) + 1}${delim} `;
  return { from: caret, text: `\n${indent}${next}` };
}

const URL_ONLY = /^(https?:\/\/|mailto:)[^\s<>"]+$/i;

/** Pasting a lone URL over selected (non-URL, single-line) text makes a link. */
export function linkFromPaste(selected: string, pasted: string): string | null {
  const url = pasted.trim();
  if (!selected || !URL_ONLY.test(url) || selected.includes('\n') || URL_ONLY.test(selected.trim())) return null;
  return `[${selected}](${url})`;
}

/** Wire the helpers to a composer textarea. `replace` swaps a range for text
 *  keeping the browser's undo stack, then selects [selStart, selEnd). */
export function install(el: HTMLTextAreaElement, opts: {
  replace: (from: number, to: number, text: string, selStart: number, selEnd: number) => void;
  /** True when Enter (without Shift) inserts a newline here rather than sending. */
  enterIsNewline: () => boolean;
}): void {
  el.addEventListener('keydown', (e) => {
    if (e.isComposing || e.altKey || e.defaultPrevented) return;
    const mod = (e.metaKey || e.ctrlKey) && !(e.metaKey && e.ctrlKey);
    const key = e.key.toLowerCase();
    if (mod && !e.shiftKey && key in MARKERS) {
      // Ctrl+E/Ctrl+B are line motions on a Mac; only ⌘ there.
      if (e.ctrlKey && /Mac|iPhone|iPad/.test(navigator.platform)) return;
      e.preventDefault();
      const r = wrapSelection(el.value, el.selectionStart, el.selectionEnd, MARKERS[key]);
      opts.replace(r.from, r.to, r.text, r.from + r.selStart, r.from + r.selEnd);
      return;
    }
    if (e.key === 'Enter' && !mod && (e.shiftKey || opts.enterIsNewline())) {
      if (el.selectionStart !== el.selectionEnd) return;
      const r = continueList(el.value, el.selectionStart);
      if (!r) return;
      e.preventDefault();
      const caret = r.from + r.text.length;
      opts.replace(r.from, el.selectionStart, r.text, caret, caret);
    }
  });
  el.addEventListener('paste', (e) => {
    const start = el.selectionStart, end = el.selectionEnd;
    if (start === end) return;
    const pasted = e.clipboardData?.getData('text/plain') ?? '';
    const link = linkFromPaste(el.value.slice(start, end), pasted);
    if (!link) return;
    e.preventDefault();
    opts.replace(start, end, link, start + link.length, start + link.length);
  });
}
