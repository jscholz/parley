/**
 * @fileoverview The app's glyph set, one function per CONCEPT (the
 * web↔iPhone unification spec, /tmp/ux-audit/SPEC.md "Glyphs", 2026-12-16).
 *
 * Every glyph is an outline SVG on a 24 grid with ONE stroke width (1.75),
 * round caps and joins, drawn in currentColor, so a glyph takes its
 * button's colour and every icon in the chrome has the same weight. The
 * iPhone app draws the SF Symbol named beside each function; keep the
 * shapes close to those.
 *
 * Name a function after what the icon MEANS (newChat, shelf), never after
 * what it looks like (pencilSquare, tray): two concepts can share a shape
 * today and part ways later without every call site changing.
 *
 * Exceptions to "outline only" are explicit and few: the call button and
 * the send button are the composer's filled accent controls, the record
 * dot is a filled dot inside a ring (record.circle), the ellipsis dots are
 * solid so they read at 14 px, the media player's main play/pause is
 * filled (media convention: mediaPlay / mediaPause), and a saved message's
 * bookmark is filled (bookmarkFilled: outline = not saved, filled = saved).
 *
 * ONE module (2026-12-16, H2): the shelf's glyphs (documents, saved,
 * activity, the document header and the meeting player) used to live in
 * src/ui/shelfIcons.ts; they are here now, under the same concept names.
 * `icon(name, opts)` renders any glyph by name; `mountGlyphs` fills the
 * `data-glyph` placeholders in index.html.
 */

export interface GlyphOptions {
  /** Rendered size in CSS px (width and height). Default 24. */
  size?: number;
  /** Extra attributes on the <svg> (e.g. { 'data-icon': 'mic' }). */
  attrs?: Record<string, string>;
  /** Class name(s) for the <svg>. */
  className?: string;
}

const STROKE = 1.75;

function esc(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Wrap path markup in the shared outline <svg>. Decorative: aria-hidden,
 *  the button that holds it carries the label. */
function svg(body: string, opts: GlyphOptions = {}): string {
  const size = opts.size ?? 24;
  const extra = Object.entries(opts.attrs || {}).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
  const cls = opts.className ? ` class="${esc(opts.className)}"` : '';
  return `<svg${cls} viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor"`
    + ` stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"${extra}>`
    + `${body}</svg>`;
}

/** sidebar.left — rectangle with a bar down its left side. */
export const drawerToggle = (o?: GlyphOptions) =>
  svg('<rect x="3" y="4" width="18" height="16" rx="2.5"/><line x1="9" y1="4" x2="9" y2="20"/>', o);

/** sidebar.right — the mirror of drawerToggle: the right drawer's one
 *  toggle in the chat header (2026-12-25). */
export const drawerToggleRight = (o?: GlyphOptions) =>
  svg('<rect x="3" y="4" width="18" height="16" rx="2.5"/><line x1="15" y1="4" x2="15" y2="20"/>', o);

/** square.and.pencil — open square with a pencil across its corner. */
export const newChat = (o?: GlyphOptions) =>
  svg('<path d="M11 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V13"/>'
    + '<path d="M17.6 3.6a2 2 0 0 1 2.8 2.8L12 14.8l-3.6.8.8-3.6z"/>', o);

/** tray — the shelf (documents, saved, activity). */
export const shelf = (o?: GlyphOptions) =>
  svg('<path d="M3.5 13.5 6 5.6A2 2 0 0 1 7.9 4.2h8.2A2 2 0 0 1 18 5.6l2.5 7.9"/>'
    + '<path d="M3.5 13.5V18a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-4.5h-5a3 3 0 0 1-6 0z"/>', o);

/** ellipsis — three horizontal dots (never a text ⋮ / ⋯). */
export const more = (o?: GlyphOptions) =>
  svg('<circle cx="5.5" cy="12" r="1.1" fill="currentColor"/><circle cx="12" cy="12" r="1.1" fill="currentColor"/><circle cx="18.5" cy="12" r="1.1" fill="currentColor"/>', o);

/** doc.on.doc — two overlapping rounded squares. */
export const copy = (o?: GlyphOptions) =>
  svg('<rect x="8.5" y="8.5" width="12" height="12" rx="2.5"/><path d="M15.5 8.5V6A2.5 2.5 0 0 0 13 3.5H6A2.5 2.5 0 0 0 3.5 6v7A2.5 2.5 0 0 0 6 15.5h2.5"/>', o);

/** pin — pushpin: a PINNED CHAT (organises the chat list). Messages are
 *  never pinned; they are saved (`bookmark`). */
export const pin = (o?: GlyphOptions) =>
  svg('<path d="M9 3.5h6"/><path d="M10 3.5v6.2L7 13v1.5h10V13l-3-3.3V3.5"/><line x1="12" y1="14.5" x2="12" y2="20.5"/>', o);

const BOOKMARK = 'M7.5 3.5h9a1.5 1.5 0 0 1 1.5 1.5v15.2l-6-4.3-6 4.3V5a1.5 1.5 0 0 1 1.5-1.5z';
/** bookmark — save a message / the Saved shelf (2026-12-18: messages are
 *  SAVED, chats are PINNED — Slack's "Save for later" vs "Pin to channel"). */
export const bookmark = (o?: GlyphOptions) => svg(`<path d="${BOOKMARK}"/>`, o);

/** bookmark.fill — a saved message. Filled (explicit exception: the
 *  outline/filled pair IS the saved state); the stroke stays so the
 *  silhouette matches the outline exactly. */
export const bookmarkFilled = (o?: GlyphOptions) => svg(`<path d="${BOOKMARK}" fill="currentColor"/>`, o);

/** play — speak a reply. OUTLINE triangle (not filled). */
export const speak = (o?: GlyphOptions) =>
  svg('<path d="M7.5 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L8.7 4.5a.8.8 0 0 0-1.2.7z"/>', o);

/** envelope.badge — mark unread. */
export const markUnread = (o?: GlyphOptions) =>
  svg('<path d="M15 5.5H5.5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2V11"/><path d="m3.8 8 8.2 5.5 4-2.7"/><circle cx="19" cy="6" r="2.2"/>', o);

/** arrow.triangle.branch — fork. */
export const fork = (o?: GlyphOptions) =>
  svg('<circle cx="6" cy="5.5" r="2"/><circle cx="6" cy="18.5" r="2"/><circle cx="18" cy="8" r="2"/><line x1="6" y1="7.5" x2="6" y2="16.5"/><path d="M18 10c0 4-6 3.5-11.2 7.2"/>', o);

/** arrow.uturn.backward — rewind / restore. */
export const rewind = (o?: GlyphOptions) =>
  svg('<path d="M9 14 4.5 9.5 9 5"/><path d="M4.5 9.5H15a4.5 4.5 0 0 1 0 9h-3"/>', o);

/** bubble.left — open in chat. */
export const openInChat = (o?: GlyphOptions) =>
  svg('<path d="M20.5 11.5a7.5 7 0 0 1-10.6 6.4L4 19.5l1.4-4.2a6.7 6.7 0 0 1-.9-3.8 8 7 0 0 1 16 0z"/>', o);

/** Full screen (desktop only) — arrows out ↗↙. */
export const fullScreen = (o?: GlyphOptions) =>
  svg('<polyline points="14 4 20 4 20 10"/><line x1="20" y1="4" x2="13.5" y2="10.5"/><polyline points="10 20 4 20 4 14"/><line x1="4" y1="20" x2="10.5" y2="13.5"/>', o);

/** square.and.arrow.up — share. */
export const share = (o?: GlyphOptions) =>
  svg('<path d="M8.5 9H7a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1.5"/><polyline points="8.5 6 12 2.5 15.5 6"/><line x1="12" y1="2.5" x2="12" y2="14"/>', o);

/** arrow.down.to.line — download. */
export const download = (o?: GlyphOptions) =>
  svg('<line x1="12" y1="3.5" x2="12" y2="15"/><polyline points="7 10.5 12 15.5 17 10.5"/><line x1="5" y1="20" x2="19" y2="20"/>', o);

/** xmark — close / dismiss / clear (never a text "x" or "×"). */
export const close = (o?: GlyphOptions) =>
  svg('<line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/>', o);

/** record.circle — record a meeting: ring + filled dot. */
export const recordMeeting = (o?: GlyphOptions) =>
  svg('<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.6" fill="currentColor" stroke="none"/>', o);

/** doc.text — a document. */
export const document_ = (o?: GlyphOptions) =>
  svg('<path d="M14 3.5H7A2 2 0 0 0 5 5.5v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5z"/><polyline points="14 3.5 14 8.5 19 8.5"/><line x1="8.5" y1="13" x2="15.5" y2="13"/><line x1="8.5" y1="16.5" x2="13" y2="16.5"/>', o);

/** waveform — a meeting document (and the live-call button's mark). */
export const meetingDoc = (o?: GlyphOptions) =>
  svg('<line x1="4" y1="10" x2="4" y2="14"/><line x1="8" y1="7" x2="8" y2="17"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="16" y1="7.5" x2="16" y2="16.5"/><line x1="20" y1="10.5" x2="20" y2="13.5"/>', o);

/** globe — a web page. */
export const webPage = (o?: GlyphOptions) =>
  svg('<circle cx="12" cy="12" r="8.5"/><line x1="3.5" y1="12" x2="20.5" y2="12"/><path d="M12 3.5a13 13 0 0 1 0 17 13 13 0 0 1 0-17z"/>', o);

/** bell — activity. */
export const activity = (o?: GlyphOptions) =>
  svg('<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20.5a2.2 2.2 0 0 0 4 0"/>', o);

/** plus — attach (the composer's + menu). */
export const attach = (o?: GlyphOptions) =>
  svg('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>', o);

// ── Composer and live-audio concepts (not in the spec's table, same rules) ──

/** person.badge.plus — the capture pill hides the vertical stroke once joined. */
export const inviteAgent = (o?: GlyphOptions) =>
  svg('<circle cx="9" cy="7" r="4"/><path d="M2 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2M16 9h7"/><path class="invite-plus" d="M19.5 5.5v7"/>', o);

/** mic — dictate. */
export const dictate = (o?: GlyphOptions) =>
  svg('<rect x="9" y="3" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><line x1="12" y1="17.5" x2="12" y2="21"/>', o);

/** mic.slash — a call's microphone is muted. */
export const micOff = (o?: GlyphOptions) =>
  svg('<rect x="9" y="3" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><line x1="12" y1="17.5" x2="12" y2="21"/><line x1="4" y1="3.5" x2="20" y2="19.5"/>', o);

/** stop.fill-ish — stop the live voice path (outline square). */
export const stop = (o?: GlyphOptions) =>
  svg('<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>', o);

/** waveform.circle.fill — start a live call. The waveform is drawn in the
 *  button's foreground; the accent circle is the button's own background. */
export const liveCall = (o?: GlyphOptions) =>
  svg('<line x1="6" y1="10.5" x2="6" y2="13.5"/><line x1="9" y1="8" x2="9" y2="16"/><line x1="12" y1="5.5" x2="12" y2="18.5"/><line x1="15" y1="8" x2="15" y2="16"/><line x1="18" y1="10.5" x2="18" y2="13.5"/>', o);

/** video.fill-ish — start a VIDEO call (a duplex call with the camera on).
 *  Drawn in the button's foreground like `liveCall`; the accent circle is
 *  the button's own background. */
export const videoCall = (o?: GlyphOptions) =>
  svg('<rect x="3" y="7" width="12.5" height="10" rx="2.25"/><path d="M15.5 10.6 21 7.5v9l-5.5-3.1z"/>', o);

/** arrow.triangle.2.circlepath.camera — switch between front and back cameras. */
export const cameraSwitch = (o?: GlyphOptions) =>
  svg('<path d="M20.5 18a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2H8l1.7-2.5h4.6L16 7h2.5a2 2 0 0 1 2 2z"/>'
    + '<path d="M9.2 12.2a3 3 0 0 1 5.2-1.2"/><polyline points="14.6 9.4 14.6 11.2 12.8 11.2"/>'
    + '<path d="M14.8 14.6a3 3 0 0 1-5.2 1.2"/><polyline points="9.4 17.4 9.4 15.6 11.2 15.6"/>', o);

/** video.slash — turn the camera off (the call goes on). */
export const cameraOff = (o?: GlyphOptions) =>
  svg('<path d="M15.5 10.6 21 7.5v9l-4.3-2.4"/><path d="M15.5 14.5V9.25A2.25 2.25 0 0 0 13.25 7H8.5M5 7.3A2.25 2.25 0 0 0 3 9.5v5.25A2.25 2.25 0 0 0 5.25 17h8.25"/><line x1="3" y1="3.5" x2="20.5" y2="21"/>', o);

/** arrow.down.right.and.arrow.up.left — make a floating view small. */
export const minimize = (o?: GlyphOptions) =>
  svg('<polyline points="4.5 14 10 14 10 19.5"/><line x1="3.5" y1="20.5" x2="10" y2="14"/><polyline points="19.5 10 14 10 14 4.5"/><line x1="20.5" y1="3.5" x2="14" y2="10"/>', o);

/** arrow.up — send. */
export const send = (o?: GlyphOptions) =>
  svg('<line x1="12" y1="19" x2="12" y2="5.5"/><polyline points="6 11.5 12 5.5 18 11.5"/>', o);

/** checkmark — accept (batch dictation drops its text in the composer). */
export const accept = (o?: GlyphOptions) =>
  svg('<polyline points="19.5 6.5 9.5 16.5 4.5 11.5"/>', o);

/** chevron.down — opens a small options menu. */
export const chevronDown = (o?: GlyphOptions) =>
  svg('<polyline points="6.5 9.5 12 15 17.5 9.5"/>', o);

/** camera — take a photo. */
export const camera = (o?: GlyphOptions) =>
  svg('<path d="M20.5 18a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2H8l1.7-2.5h4.6L16 7h2.5a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="3.5"/>', o);

/** photo.on.rectangle / folder — photos & files. */
export const photosAndFiles = (o?: GlyphOptions) =>
  svg('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="m20.5 15.5-4.5-4.5-8.5 8"/>', o);

/** phone.down — end a call. */
export const endCall = (o?: GlyphOptions) =>
  svg('<path d="M3.5 13.8c4.7-4.1 12.3-4.1 17 0l-1.6 2.6-3.4-1.2-.4-2.4a11 11 0 0 0-6.2 0l-.4 2.4-3.4 1.2z"/>', o);

// ── Shelf, document header and meeting player (was src/ui/shelfIcons.ts) ──

/** magnifyingglass — search chats and messages. */
export const search = (o?: GlyphOptions) =>
  svg('<circle cx="11" cy="11" r="6.5"/><line x1="20" y1="20" x2="15.8" y2="15.8"/>', o);

/** chevron.right — a row that opens a screen, a folded disclosure. */
export const chevronRight = (o?: GlyphOptions) => svg('<path d="M9.5 6l6 6-6 6"/>', o);

/** chevron.up — collapse. */
export const chevronUp = (o?: GlyphOptions) => svg('<path d="M6 14.5l6-6 6 6"/>', o);

/** chevron.left — back to the previous screen. */
export const back = (o?: GlyphOptions) => svg('<path d="M14.5 6l-6 6 6 6"/>', o);

/** Full screen, leave (desktop only) — arrows in. */
export const fullScreenExit = (o?: GlyphOptions) =>
  svg('<path d="M20 10h-6V4"/><path d="M14 10l6.5-6.5"/><path d="M4 14h6v6"/><path d="M10 14l-6.5 6.5"/>', o);

/** pencil — rename. */
export const rename = (o?: GlyphOptions) =>
  svg('<path d="M15.5 5.5l3 3"/><path d="M5 19l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L9 18z"/>', o);

/** trash — delete. */
export const trash = (o?: GlyphOptions) =>
  svg('<path d="M4.5 6.5h15"/><path d="M9.5 6.5V4.5h5v2"/><path d="M6.5 6.5l.8 12.5a1.5 1.5 0 0 0 1.5 1.5h6.4a1.5 1.5 0 0 0 1.5-1.5l.8-12.5"/><path d="M10 10.5v6"/><path d="M14 10.5v6"/>', o);

/** link — copy link. */
export const link = (o?: GlyphOptions) =>
  svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2"/>', o);

const FIFTEEN = '<text x="12" y="15.6" text-anchor="middle" font-size="8" font-weight="600" fill="currentColor" stroke="none" font-family="system-ui, -apple-system, sans-serif">15</text>';
/** gobackward.15 — the arrow opens from 12 o'clock; "15" sits inside the ring. */
export const back15 = (o?: GlyphOptions) =>
  svg('<path d="M9 3.6A8.5 8.5 0 1 1 3.9 9"/><path d="M9.3 1.3 9 3.6l2.3.9"/>' + FIFTEEN, o);

/** goforward.15. */
export const forward15 = (o?: GlyphOptions) =>
  svg('<path d="M15 3.6A8.5 8.5 0 1 0 20.1 9"/><path d="M14.7 1.3l.3 2.3-2.3.9"/>' + FIFTEEN, o);

/** play.fill — the media player's main button (filled: media convention). */
export const mediaPlay = (o?: GlyphOptions) =>
  svg('<path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5A.8.8 0 0 0 8 5.2z" fill="currentColor" stroke="none"/>', o);

/** pause.fill — the media player's main button while playing. */
export const mediaPause = (o?: GlyphOptions) =>
  svg('<rect x="6.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/>', o);

/** pause — pause a spoken reply (outline, the partner of `speak`). */
export const pauseSpeak = (o?: GlyphOptions) =>
  svg('<line x1="9" y1="5.5" x2="9" y2="18.5"/><line x1="15" y1="5.5" x2="15" y2="18.5"/>', o);

/** checkmark — done (copied). Alias of `accept` under its own concept. */
export const done = (o?: GlyphOptions) => svg('<polyline points="19.5 6.5 9.5 16.5 4.5 11.5"/>', o);

/** Every glyph by concept name — what `mountGlyphs` reads from
 *  `data-glyph="<name>"` placeholders in index.html. */
export const GLYPHS = {
  drawerToggle, drawerToggleRight, newChat, shelf, more, copy, pin, bookmark, bookmarkFilled, speak, markUnread, fork, rewind,
  openInChat, fullScreen, share, download, close, recordMeeting, document: document_,
  meetingDoc, webPage, activity, attach, dictate, inviteAgent, micOff, stop, liveCall, videoCall, cameraSwitch, cameraOff, minimize, send, accept,
  chevronDown, camera, photosAndFiles, endCall,
  search, chevronRight, chevronUp, back, fullScreenExit, rename, trash, link,
  back15, forward15, mediaPlay, mediaPause, pauseSpeak, done,
} as const;

export type GlyphName = keyof typeof GLYPHS;

/** SVG markup for any glyph by concept name. */
export function icon(name: GlyphName, opts: GlyphOptions = {}): string {
  return GLYPHS[name](opts);
}

/** Kind glyph for a shelf document: meetings = waveform, HTML = globe
 *  ("Web page"), everything else = doc.text. */
export function docKindIcon(doc: { source?: string; format?: string }): GlyphName {
  if (doc.source === 'capture') return 'meetingDoc';
  if (doc.format === 'html') return 'webPage';
  return 'document';
}

/** The word for a document's kind in meta lines ("Markdown · updated 2h
 *  ago"), same vocabulary as the iPhone's Documents list. */
export function docKindLabel(doc: { source?: string; format?: string; content?: string }): string {
  // A live voice call's transcript (proxy captureLive.ts) says so on its
  // meta line, under the title.
  if (doc.source === 'capture') return /^#[^\n]*\n+_Live call\b/.test(doc.content || '') ? 'Live call' : 'Meeting';
  if (doc.format === 'html') return 'Web page';
  if (doc.format === 'markdown') return 'Markdown';
  return 'Text';
}

/** Fill every `[data-glyph]` placeholder under `root` with its glyph.
 *  A placeholder may carry `data-glyph-size` and `data-glyph-icon` (the
 *  latter becomes the svg's `data-icon`, which some CSS state swaps key
 *  on, e.g. the mic's mic/stop pair). Idempotent: a filled placeholder is
 *  replaced by its svg, so a second pass finds nothing. */
export function mountGlyphs(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-glyph]').forEach((el) => {
    const name = el.dataset.glyph as GlyphName;
    const fn = GLYPHS[name];
    if (!fn) return;
    const attrs: Record<string, string> = {};
    if (el.dataset.glyphIcon) attrs['data-icon'] = el.dataset.glyphIcon;
    if (el.hasAttribute('hidden')) attrs.hidden = '';
    const size = el.dataset.glyphSize ? Number(el.dataset.glyphSize) : undefined;
    const tpl = document.createElement('template');
    tpl.innerHTML = fn({ size, attrs, className: el.className || undefined });
    const node = tpl.content.firstElementChild;
    if (node) el.replaceWith(node);
  });
}
