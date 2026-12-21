// Ephemeral reader content. Never put speculative words into the shelf,
// download, chat history or the proxy's transcript.md.
export const TRANSCRIPT_CHANGED = 'parley:meeting-transcript';
let active: { id: string; body: HTMLElement; interim: HTMLElement; visible: boolean } | undefined;

export function meetingTranscript(id: string): HTMLElement | undefined {
  return active?.id === id && active.visible ? active.body : undefined;
}

function changed(id: string): void {
  window.dispatchEvent(new CustomEvent(TRANSCRIPT_CHANGED, { detail: id }));
}

export function clearMeetingTranscript(): void {
  const previous = active;
  active = undefined;
  if (previous?.visible) changed(previous.id);
}

export function meetingWriter(id: string, signal: AbortSignal) {
  if (active?.id !== id) {
    clearMeetingTranscript();
    const body = document.createElement('div');
    body.className = 'doc-drawer-content meeting-lines';
    const interim = document.createElement('div');
    interim.className = 'meeting-interim';
    body.append(interim);
    active = { id, body, interim, visible: false };
  }
  const view = active;
  const { body, interim } = view;
  // Indices restart on every invitation, removal or resume. Keep prior
  // peers' rows in the document but outside this peer's editable range.
  const rows: HTMLElement[] = [];
  let settled = 0;
  signal.addEventListener('abort', () => {
    interim.textContent = '';
    if (view.visible && body.childElementCount === 1) {
      view.visible = false;
      changed(id);
    }
  }, { once: true });

  function update(edit: () => void): void {
    if (signal.aborted || active !== view) return;
    const wasVisible = view.visible;
    const reader = body.parentElement;
    const scroll = reader?.classList.contains('doc-fullscreen-body') ? reader.parentElement : reader;
    const follow = scroll && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 32;
    edit();
    view.visible = body.childElementCount > 1 || !!interim.textContent;
    if (wasVisible !== view.visible) changed(id);
    if (follow) scroll.scrollTop = scroll.scrollHeight;
  }
  return {
    unavailable() {
      if (signal.aborted || active !== view) return;
      interim.textContent = '';
      view.visible = false;
      changed(id);
    },
    line(text: string, final: boolean) {
      update(() => {
        interim.textContent = final ? '' : text;
        if (!final || !text) return;
        const row = document.createElement('div');
        row.textContent = text;
        rows.push(row);
        body.insertBefore(row, interim);
      });
    },
    correct(first: number, stop: number, text: string) {
      if (!Number.isInteger(first) || !Number.isInteger(stop) || first < settled ||
          stop <= first || stop > rows.length || typeof text !== 'string' || !text.trim() || !view.visible) return;
      update(() => {
        rows[first].textContent = text;
        for (let i = first + 1; i < stop; i++) rows[i].remove();
        settled = stop;
      });
    },
  };
}

export type MeetingWriter = ReturnType<typeof meetingWriter>;
