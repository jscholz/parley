/**
 * Quote lines LOOK like quotes inside the composer (2026-12-15).
 *
 * The textarea stays the one source of truth — plain markdown, so dictation
 * insert-at-caret, drafts, slash commands, mentions, autosize, undo and send
 * are untouched. What changes is only what you see: while the text has a
 * line starting with `>`, views BEHIND the textarea (same box, same font
 * metrics, same wrapping) draw the same text, and the textarea's own glyphs
 * turn transparent (caret, selection, placeholder, IME and spellcheck still
 * belong to the textarea). A quote line is drawn muted with a bar in the
 * left padding; its `> ` marker is transparent but keeps its width, so every
 * glyph — and therefore the caret — sits exactly where the textarea puts it.
 *
 * Two layers, both one block of text exactly as the textarea holds it (line
 * i is the inline element at childNodes[2i], '\n' text nodes between):
 *  - the glyph layer, where a quote line is only recoloured;
 *  - the bar layer, transparent text, where a quote line's inline box
 *    carries the bar (a box-shadow in the left padding, the box padded
 *    vertically to the full line height; see .composer-quote-bars).
 * Measured 2026-12-15 in Chromium (pixel diffs of textarea glyphs vs view
 * glyphs): an inline box with vertical padding is snapped to the pixel grid
 * on its own and moves its glyphs 1px off the textarea's, and so does layout
 * or paint containment on the view (hence `contain: size style`). So nothing
 * that holds visible glyphs has decorations; the bar layer's glyphs are
 * invisible, and a bar 1px off is not.
 *
 * With no quote line the views are display:none and empty, and the textarea
 * draws itself as it always did: ordinary typing pays one regex test per
 * frame, nothing else (the composer's typing-lag history). In quote mode a
 * keystroke re-renders in the next animation frame, touching only the lines
 * whose text changed, with no layout reads; scroll position follows the
 * textarea's own scroll events.
 */

/** A markdown blockquote line, nested markers included: `> a`, `>> b`, `  > > c`. */
const QUOTE_LINE = /^([ \t]*(?:>[ \t]?)+)([^]*)$/;
const ANY_QUOTE = /^[ \t]*>/m;

/** True when `value` has at least one quote line. Exported for tests. */
export function hasQuoteLine(value: string): boolean {
  return ANY_QUOTE.test(value);
}

/** Split a line into its quote marker and the quoted text, or null for an
 *  ordinary line. Exported for tests. */
export function splitQuoteLine(line: string): { marker: string; text: string } | null {
  const m = QUOTE_LINE.exec(line);
  return m ? { marker: m[1], text: m[2] } : null;
}

/** Draw line `text` into its inline element. */
function fill(span: HTMLElement, text: string, last: boolean): void {
  const q = splitQuoteLine(text);
  if (q) {
    span.className = 'cq-quote';
    const mark = document.createElement('span');
    mark.className = 'cq-mark';
    mark.textContent = q.marker;
    span.replaceChildren(mark, q.text);
  } else {
    span.className = '';
    span.textContent = text;
    // A trailing newline still opens an empty last line in the textarea; in
    // a div it would not, without something on that line.
    if (!text && last) span.replaceChildren(document.createElement('br'));
  }
}

/** Bring `view` from showing `drawn` to showing `lines`. */
function update(view: HTMLElement, drawn: string[], lines: string[]): void {
  const nodes = view.childNodes;
  const last = lines.length - 1;
  for (let i = 0; i <= last; i++) {
    if (i >= drawn.length) {
      if (i > 0) view.appendChild(document.createTextNode('\n'));
      const span = document.createElement('span');
      fill(span, lines[i], i === last);
      view.appendChild(span);
    } else if (drawn[i] !== lines[i] || i === last || i === drawn.length - 1) {
      // The last line (old or new) may gain or lose its placeholder <br>.
      fill(nodes[2 * i] as HTMLElement, lines[i], i === last);
    }
  }
  while (nodes.length > 2 * last + 1) view.lastChild!.remove();
}

/** Wire the views (every `.composer-quote-view` in `field`, which also
 *  holds `el`) to the textarea; CSS (.composer-field) does the rest. */
export function install(el: HTMLTextAreaElement, field: HTMLElement): void {
  const views = [...field.querySelectorAll<HTMLElement>('.composer-quote-view')];
  if (!views.length) return;
  let active = false;
  let frame = 0;
  /** The textarea's scrollTop as of its last scroll event (no layout read). */
  let scrolled = 0;
  /** The lines the views currently show, to touch only changed ones. */
  let drawn: string[] = [];

  const render = (): void => {
    frame = 0;
    const value = el.value;
    const on = hasQuoteLine(value);
    if (on !== active) {
      active = on;
      field.classList.toggle('has-quotes', on);
      if (!on) {
        for (const v of views) v.replaceChildren();
        drawn = [];
        return;
      }
    }
    if (!on) return;
    const lines = value.split('\n');
    for (const v of views) update(v, drawn, lines);
    drawn = lines;
    // A scrolled textarea (a draft past the height cap): re-apply its offset,
    // since a view may have clamped it while its new lines were not drawn
    // yet. Unscrolled — every short message — costs nothing here.
    if (scrolled > 0) for (const v of views) v.scrollTop = scrolled;
  };

  const schedule = (): void => {
    if (!frame) frame = requestAnimationFrame(render);
  };

  el.addEventListener('input', schedule);
  el.addEventListener('scroll', () => {
    scrolled = el.scrollTop;
    if (active) for (const v of views) v.scrollTop = scrolled;
  });

  // Programmatic writes (drafts restoring, send clearing, slash commands,
  // Ctrl-K, the fallback inserts) set .value without an 'input' event.
  // Catch every one at the source rather than at each of a dozen call
  // sites: an own accessor that defers to the native one, then schedules.
  const native = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  if (native?.get && native.set) {
    const { get, set } = native;
    Object.defineProperty(el, 'value', {
      configurable: true,
      enumerable: native.enumerable,
      get() { return get.call(this); },
      set(v: string) { set.call(this, v); schedule(); },
    });
  }
  scrolled = el.scrollTop;
  schedule();
}
