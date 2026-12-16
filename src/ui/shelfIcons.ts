/**
 * @fileoverview Shelf glyphs (Documents · Pins · Activity, the document
 * header and the meeting player) — the web half of the one glyph set the
 * web↔iPhone unification decided on (spec 2026-12-16, "Glyphs"):
 *
 *   outline SVG on a 24 grid, ONE stroke width (1.75), round caps and
 *   joins, currentColor. Every icon is outline except the media player's
 *   main play/pause, which may be filled (media convention).
 *
 * The SF Symbol each glyph stands in for is named beside it, so the two
 * platforms can be checked against each other.
 *
 * A separate module from the header/composer glyphs (src/ui/icons.ts) only
 * because the two were drawn in parallel; a later pass merges them.
 */

export type ShelfIconName =
  | 'tray'          // tray
  | 'document'      // doc.text
  | 'waveform'      // waveform (meeting doc)
  | 'globe'         // globe (web page)
  | 'pin'           // pin
  | 'bell'          // bell (activity)
  | 'close'         // xmark
  | 'more'          // ellipsis
  | 'chat'          // bubble.left
  | 'fullscreen'    // (desktop only) arrows out
  | 'fullscreenExit'// arrows in
  | 'download'      // arrow.down.to.line
  | 'share'         // square.and.arrow.up
  | 'rename'        // pencil
  | 'trash'         // trash
  | 'link'          // link
  | 'chevronRight'  // chevron.right
  | 'chevronDown'   // chevron.down
  | 'chevronUp'     // chevron.up
  | 'back15'        // gobackward.15
  | 'forward15'     // goforward.15
  | 'play'          // play.fill (media button)
  | 'pause';        // pause.fill (media button)

/** Inner markup per glyph (24 grid). Paths only — the <svg> wrapper
 *  carries the shared stroke attributes. */
const PATHS: Record<ShelfIconName, string> = {
  tray: '<path d="M3.5 13.5 6 5.5A1.5 1.5 0 0 1 7.4 4.5h9.2A1.5 1.5 0 0 1 18 5.5l2.5 8"/><path d="M3.5 13.5V18a1.5 1.5 0 0 0 1.5 1.5h14a1.5 1.5 0 0 0 1.5-1.5v-4.5h-5l-1.5 2.5h-4L8.5 13.5z"/>',
  document: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6"/><path d="M9 17h6"/>',
  waveform: '<path d="M3 11v2"/><path d="M6.5 8v8"/><path d="M10 4.5v15"/><path d="M13.5 7.5v9"/><path d="M17 10v4"/><path d="M20.5 11v2"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.3 2.4 3.5 5.2 3.5 8.5s-1.2 6.1-3.5 8.5c-2.3-2.4-3.5-5.2-3.5-8.5s1.2-6.1 3.5-8.5z"/>',
  pin: '<path d="M12 16.5V21"/><path d="M9 4h6"/><path d="M10 4v5.5L7 13v1.5h10V13l-3-3.5V4"/>',
  bell: '<path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5z"/><path d="M10 20.5a2.2 2.2 0 0 0 4 0"/>',
  close: '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>',
  more: '<circle cx="5.5" cy="12" r="1.1" fill="currentColor"/><circle cx="12" cy="12" r="1.1" fill="currentColor"/><circle cx="18.5" cy="12" r="1.1" fill="currentColor"/>',
  chat: '<path d="M5 5h14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 17h-8l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 5 5z"/>',
  fullscreen: '<path d="M14 4h6v6"/><path d="M20 4l-6.5 6.5"/><path d="M10 20H4v-6"/><path d="M4 20l6.5-6.5"/>',
  fullscreenExit: '<path d="M20 10h-6V4"/><path d="M14 10l6.5-6.5"/><path d="M4 14h6v6"/><path d="M10 14l-6.5 6.5"/>',
  download: '<path d="M12 4v11"/><path d="M7.5 10.5 12 15l4.5-4.5"/><path d="M5 20h14"/>',
  share: '<path d="M12 3.5v11"/><path d="M8 7.5l4-4 4 4"/><path d="M8.5 10.5H7a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5v-7a1.5 1.5 0 0 0-1.5-1.5h-1.5"/>',
  rename: '<path d="M15.5 5.5l3 3"/><path d="M5 19l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L9 18z"/>',
  trash: '<path d="M4.5 6.5h15"/><path d="M9.5 6.5V4.5h5v2"/><path d="M6.5 6.5l.8 12.5a1.5 1.5 0 0 0 1.5 1.5h6.4a1.5 1.5 0 0 0 1.5-1.5l.8-12.5"/><path d="M10 10.5v6"/><path d="M14 10.5v6"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2"/>',
  chevronRight: '<path d="M9.5 6l6 6-6 6"/>',
  chevronDown: '<path d="M6 9.5l6 6 6-6"/>',
  chevronUp: '<path d="M6 14.5l6-6 6 6"/>',
  // The arrow opens from 12 o'clock; "15" sits inside the ring.
  back15: '<path d="M9 3.6A8.5 8.5 0 1 1 3.9 9"/><path d="M9.3 1.3 9 3.6l2.3.9"/><text x="12" y="15.6" text-anchor="middle" font-size="8" font-weight="600" fill="currentColor" stroke="none" font-family="system-ui, -apple-system, sans-serif">15</text>',
  forward15: '<path d="M15 3.6A8.5 8.5 0 1 0 20.1 9"/><path d="M14.7 1.3l.3 2.3-2.3.9"/><text x="12" y="15.6" text-anchor="middle" font-size="8" font-weight="600" fill="currentColor" stroke="none" font-family="system-ui, -apple-system, sans-serif">15</text>',
  // Media button glyphs: filled (the one sanctioned exception).
  play: '<path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5A.8.8 0 0 0 8 5.2z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/>',
};

export const SHELF_ICON_STROKE = 1.75;

/** SVG markup for a shelf glyph. `size` sets width/height (CSS may still
 *  override); `extra` adds attributes such as `data-icon="play"`. */
export function shelfIcon(name: ShelfIconName, opts: { size?: number; cls?: string; extra?: string } = {}): string {
  const size = opts.size ?? 20;
  const cls = opts.cls ? ` class="${opts.cls}"` : '';
  const extra = opts.extra ? ` ${opts.extra}` : '';
  return `<svg${cls} viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" `
    + `stroke-width="${SHELF_ICON_STROKE}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra}>`
    + `${PATHS[name]}</svg>`;
}

/** Kind glyph for a shelf document: meetings = waveform, HTML = globe
 *  ("Web page"), everything else = doc.text. */
export function docKindIcon(doc: { source?: string; format?: string }): ShelfIconName {
  if (doc.source === 'capture') return 'waveform';
  if (doc.format === 'html') return 'globe';
  return 'document';
}

/** The word for a document's kind in meta lines ("Markdown · updated 2h
 *  ago"), same vocabulary as the iPhone's Documents list. */
export function docKindLabel(doc: { source?: string; format?: string }): string {
  if (doc.source === 'capture') return 'Meeting';
  if (doc.format === 'html') return 'Web page';
  if (doc.format === 'markdown') return 'Markdown';
  return 'Text';
}
