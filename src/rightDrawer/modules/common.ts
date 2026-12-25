/** Fallback caption for a chat whose title is not known yet: the id
 *  without its `parley:` prefix, truncated. Only ever a stand-in — the
 *  shelf's cards name chats by TITLE (chatTitleFor) and re-render when
 *  the session list arrives. */
export function chatLabelFor(chatId: string): string {
  const stripped = chatId.replace(/^parley:/, '');
  return stripped.length > 12 ? stripped.slice(0, 12) + '…' : stripped;
}

export function formatRelativeTime(ts: number): string {
  // Clamp: doc stamps come from the SERVER clock (doc_show displayed_at)
  // — a device whose clock trails the server by a few seconds would
  // otherwise render "-3s ago".
  const diff = Math.max(0, Date.now() - ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return String(sec) + 's ago';
  const min = Math.floor(sec / 60);
  if (min < 60) return String(min) + 'm ago';
  const hr = Math.floor(min / 60);
  if (hr < 24) return String(hr) + 'h ago';
  const day = Math.floor(hr / 24);
  return String(day) + 'd ago';
}

/** A document row's tooltip: kind · state · relative time, plus the full
 *  title when the row truncates it — never a filesystem path. Truncation
 *  is measured when the tooltip is about to show (pointer or focus), since
 *  the panel's width changes with the resizer. */
export function rowTooltip(target: HTMLElement, titleEl: HTMLElement, fullTitle: string, summary: string): void {
  const apply = () => {
    const truncated = titleEl.scrollWidth > titleEl.clientWidth + 1;
    target.title = truncated ? `${fullTitle}\n${summary}` : summary;
  };
  target.title = summary;
  target.addEventListener('pointerenter', apply);
  target.addEventListener('focus', apply);
}
