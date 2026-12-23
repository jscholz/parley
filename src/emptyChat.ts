/**
 * @fileoverview The empty-chat screen (spec "Empty chat", 2026-12-16; the
 * iPhone's Greeting): the Parley mark, "What's on your mind?", and a big
 * Record a meeting button that records into THIS chat. The composer stays
 * where it is.
 *
 * "Empty" is read off the transcript DOM, not the store: a chat is empty
 * while the transcript holds no rows other than system lines ("New chat
 * started", a model note) and is not loading. A recording in progress
 * hides it too — its pill is the state on screen then, and the button
 * would only fail. Watching childList (not the subtree) keeps this to one
 * cheap check per row insert/remove.
 */

let screenEl: HTMLElement | null = null;
let columnEl: HTMLElement | null = null;
let transcriptEl: HTMLElement | null = null;
let captureActive = false;
let hasViewedChat: () => boolean = () => true;

/** True when the transcript shows nothing a person wrote or read. */
export function transcriptIsEmpty(t: ParentNode & { classList?: DOMTokenList }): boolean {
  if (t.classList?.contains('transcript-loading')) return false;
  for (const el of Array.from((t as Element).children || [])) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.classList.contains('line') && el.classList.contains('system')) continue;
    if (el.hidden) continue;
    return false;
  }
  return true;
}

function sync(): void {
  if (!screenEl || !transcriptEl) return;
  const show = hasViewedChat() && !captureActive && transcriptIsEmpty(transcriptEl);
  if (screenEl.hidden === show) screenEl.hidden = !show;
  columnEl?.classList.toggle('chat-empty', show);
  if (show) fitToTranscript();
}

/** Cover exactly the transcript's box (the column also holds the pills
 *  and the composer, whose height changes as you type). */
function fitToTranscript(): void {
  if (!screenEl || !transcriptEl) return;
  screenEl.style.top = `${transcriptEl.offsetTop}px`;
  screenEl.style.height = `${transcriptEl.offsetHeight}px`;
}

export function init(opts: {
  /** False before any chat is on screen (fresh boot before restore). */
  hasViewedChat?: () => boolean;
} = {}): void {
  screenEl = document.getElementById('empty-chat');
  transcriptEl = document.getElementById('transcript');
  columnEl = transcriptEl?.closest('.chat-column') as HTMLElement | null;
  if (!screenEl || !transcriptEl) return;
  if (opts.hasViewedChat) hasViewedChat = opts.hasViewedChat;
  new MutationObserver(sync).observe(transcriptEl, { childList: true, attributes: true, attributeFilter: ['class'] });
  try { new ResizeObserver(() => { if (!screenEl?.hidden) fitToTranscript(); }).observe(transcriptEl); } catch { /* old engine */ }
  window.addEventListener('parley:capture-state', (e) => {
    const d = (e as CustomEvent<{ active?: boolean; phase?: string }>).detail;
    captureActive = !!(d?.active || d?.phase === 'starting');
    sync();
  });
  sync();
}

/** Re-check (e.g. after the viewed chat changed without a row change). */
export function refresh(): void { sync(); }

export function onRecordMeeting(start: () => void): void {
  document.getElementById('empty-chat-record')?.addEventListener('click', start);
}
