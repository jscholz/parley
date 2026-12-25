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

/** Live dictation's phrase in progress, drawn muted (2026-12-17, as on the
 *  iPhone). The same views draw it: while there is such a range they are on
 *  even without a quote line, and its characters get the muted colour. The
 *  source is asked at each render (dictate.ts registers it), so the range is
 *  always the one that matches the text being drawn. */
let mutedSource: (() => [number, number] | null) | null = null;
let scheduleRender: (() => void) | null = null;

export function setMutedSource(fn: (() => [number, number] | null) | null): void {
  mutedSource = fn;
  scheduleRender?.();
}

/** Corrections flash (2026-12-20): the words a two-pass finalisation changed
 *  are drawn with a soft accent background that fades out, so a correction
 *  reads as a correction. Set once per finalisation (the diff is
 *  dictationDiff.ts, run by dictate.ts, never per keystroke); any edit to the
 *  text, or the timer, drops it. Ranges are offsets into the textarea value. */
let flash: [number, number][] | null = null;
let flashTimer: ReturnType<typeof setTimeout> | null = null;

/** How long the flash stays before it is removed (the CSS fade is 1.5 s). */
const FLASH_MS = 2900;   // hold ~1 s, then a slow fade (0.5 s was too quick to see)
const FLASH_REDUCED_MS = 2000;

export function flashCorrections(ranges: ReadonlyArray<{ start: number; end: number }>): void {
  clearFlash();
  const rs = ranges.filter((r) => r.end > r.start).map((r) => [r.start, r.end] as [number, number]);
  if (!rs.length) return;
  flash = rs;
  let reduced = false;
  try { reduced = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* no matchMedia */ }
  flashTimer = setTimeout(clearFlash, reduced ? FLASH_REDUCED_MS : FLASH_MS);
  scheduleRender?.();
}

/** The ranges flashing now (null: none). Exported for tests. */
export function currentFlash(): ReadonlyArray<readonly [number, number]> | null { return flash; }

function clearFlash(): void {
  if (flashTimer) { clearTimeout(flashTimer); flashTimer = null; }
  if (!flash) return;
  flash = null;
  scheduleRender?.();
}

/** The flashed parts of each line, as [from, to) within the line. Exported for tests. */
export function flashSegments(lines: string[], ranges: [number, number][] | null): [number, number][][] {
  let offset = 0;
  return lines.map((line) => {
    const s = offset, e = offset + line.length;
    offset = e + 1;
    const out: [number, number][] = [];
    if (ranges) for (const r of ranges) {
      const a = Math.max(r[0], s), b = Math.min(r[1], e);
      if (b > a) out.push([a - s, b - s]);
    }
    return out;
  });
}

/** Redraw after the muted range changed without the text changing. */
export function refreshMuted(): void { scheduleRender?.(); }

/** The muted part of each line, as [from, to) within the line; null where none. Exported for tests. */
export function mutedSegments(lines: string[], muted: [number, number] | null): ([number, number] | null)[] {
  let offset = 0;
  return lines.map((line) => {
    const s = offset, e = offset + line.length;
    offset = e + 1;
    if (!muted) return null;
    const a = Math.max(muted[0], s), b = Math.min(muted[1], e);
    return b > a ? [a - s, b - s] : null;
  });
}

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

/** Draw line `text` into its inline element; `muted` = the part of it still being dictated. */
function fill(span: HTMLElement, text: string, last: boolean, muted: [number, number] | null = null, marks: [number, number][] = []): void {
  const q = splitQuoteLine(text);
  if (marks.length && !q) {
    span.className = '';
    const parts: (string | HTMLElement)[] = [];
    let at = 0;
    for (const [a, b] of marks) {
      if (a > at) parts.push(text.slice(at, a));
      const m = document.createElement('span');
      m.className = 'cq-corrected';
      m.textContent = text.slice(a, b);
      parts.push(m);
      at = b;
    }
    if (at < text.length) parts.push(text.slice(at));
    span.replaceChildren(...parts);
    return;
  }
  if (muted && !q) {
    span.className = '';
    const m = document.createElement('span');
    m.className = 'cq-muted';
    m.textContent = text.slice(muted[0], muted[1]);
    span.replaceChildren(text.slice(0, muted[0]), m, text.slice(muted[1]));
    return;
  }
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

function segKey(seg: [number, number] | null, marks: [number, number][] | undefined): string {
  return marks && marks.length ? `${seg}|${marks.join(';')}` : String(seg);
}

/** Bring `view` from showing `drawn` to showing `lines` (and the muted parts `segs`, drawn before as `drawnSegs`). */
function update(view: HTMLElement, drawn: string[], lines: string[], segs: ([number, number] | null)[] = [], drawnSegs: string[] = [], marks: [number, number][][] = []): void {
  const nodes = view.childNodes;
  const last = lines.length - 1;
  for (let i = 0; i <= last; i++) {
    const seg = segs[i] ?? null;
    if (i >= drawn.length) {
      if (i > 0) view.appendChild(document.createTextNode('\n'));
      const span = document.createElement('span');
      fill(span, lines[i], i === last, seg, marks[i]);
      view.appendChild(span);
    } else if (drawn[i] !== lines[i] || i === last || i === drawn.length - 1 || segKey(seg, marks[i]) !== (drawnSegs[i] ?? 'null')) {
      // The last line (old or new) may gain or lose its placeholder <br>.
      fill(nodes[2 * i] as HTMLElement, lines[i], i === last, seg, marks[i]);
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
  /** Their muted parts as drawn (String of each segment). */
  let drawnSegs: string[] = [];

  const render = (): void => {
    frame = 0;
    const value = el.value;
    const raw = mutedSource?.() ?? null;
    const muted = raw && raw[1] > raw[0] && raw[0] >= 0 && raw[1] <= value.length ? raw : null;
    const on = hasQuoteLine(value) || !!muted || !!flash;
    if (on !== active) {
      active = on;
      field.classList.toggle('has-quotes', on);
      if (!on) {
        for (const v of views) v.replaceChildren();
        drawn = [];
        drawnSegs = [];
        return;
      }
    }
    if (!on) return;
    const lines = value.split('\n');
    const segs = mutedSegments(lines, muted);
    const marks = flash ? flashSegments(lines, flash) : [];
    for (const v of views) update(v, drawn, lines, segs, drawnSegs, marks);
    drawn = lines;
    drawnSegs = segs.map((g, i) => segKey(g, marks[i]));
    // A scrolled textarea (a draft past the height cap): re-apply its offset,
    // since a view may have clamped it while its new lines were not drawn
    // yet. Unscrolled — every short message — costs nothing here.
    if (scrolled > 0) for (const v of views) v.scrollTop = scrolled;
  };

  const schedule = (): void => {
    if (!frame) frame = requestAnimationFrame(render);
  };

  scheduleRender = schedule;
  // An edit drops the corrections flash (its offsets no longer hold); one null check per keystroke.
  el.addEventListener('input', () => { if (flash) clearFlash(); schedule(); });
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
