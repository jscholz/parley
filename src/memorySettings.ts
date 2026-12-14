/**
 * @fileoverview Settings › Memory files — the agent's built-in memory files
 * (`GET /api/parley/memory`: for hermes, MEMORY.md and USER.md), each opening
 * to the same viewer and plain-text editor as a skill's SKILL.md
 * (agentFileEditor.ts). The agent rewrites these files itself as it learns,
 * which is why a save is refused when the file changed since it was opened.
 */
import { type OpenFile, openAgentFile } from './agentFileEditor.ts';
import { el, getAdapter, group, note, onShown, when } from './insightsUi.ts';

interface MemoryFile {
  id: string;
  name: string;
  label?: string;
  description?: string;
  exists?: boolean;
  size?: number;
  char_count?: number;
  char_limit?: number | null;
  modified_at?: number | null;
}

let files: MemoryFile[] | null = null;
let openFile: OpenFile | null = null;
let loading = false;

function subtitle(f: MemoryFile): string {
  if (f.exists === false) return `${f.name} · not written yet`;
  const used = typeof f.char_count === 'number'
    ? (f.char_limit ? `${f.char_count.toLocaleString()} of ${f.char_limit.toLocaleString()} characters` : `${f.char_count.toLocaleString()} characters`)
    : '';
  return [f.name, used, f.modified_at ? `changed ${when(f.modified_at)}` : ''].filter(Boolean).join(' · ');
}

function render(host: HTMLElement) {
  host.innerHTML = '';
  const list = el('div');
  list.id = 'memory-list-view';
  note(list, 'What the agent keeps between chats. It edits these files itself as it learns; you can read and correct them here.', 'intro');
  const rows = group(list, 'Files');
  for (const f of files ?? []) {
    const row = el('button', 'ins-row memory-row');
    row.type = 'button';
    row.dataset.memory = f.id;
    const text = el('span', 'ins-row-text');
    text.appendChild(el('span', 'ins-row-title', f.label || f.name));
    text.appendChild(el('span', 'ins-row-sub', subtitle(f)));
    row.appendChild(text);
    row.appendChild(el('span', 'ins-row-chevron', '›'));
    row.onclick = () => {
      list.hidden = true;
      openFile = openAgentFile(file, { kind: 'memory', id: f.id, title: f.label || f.name }, {
        backLabel: 'Memory files',
        onClosed: () => { openFile = null; list.hidden = false; void load(); },
      });
    };
    rows.appendChild(row);
  }
  host.appendChild(list);
  const file = el('div', 'file-view');
  file.id = 'memory-file-view';
  file.hidden = true;
  host.appendChild(file);
}

/** Fetch + render. Leaves an open file (and any edit in it) alone. */
export async function load(): Promise<void> {
  const host = document.getElementById('memory-host');
  if (!host || loading || openFile?.isOpen()) return;
  loading = true;
  try {
    const adapter = await getAdapter();
    const payload = await adapter.listMemoryFiles();
    if (openFile?.isOpen()) return;
    if (payload === null) { files = null; host.innerHTML = ''; note(host, 'This agent has no memory files to show.'); return; }
    files = Array.isArray(payload?.data) ? payload.data : [];
    render(host);
  } catch (e: any) {
    if (!files) { host.innerHTML = ''; note(host, `Couldn't load memory: ${e?.message ?? e}`); }
  } finally {
    loading = false;
  }
}

export function init(): void {
  const host = document.getElementById('memory-host');
  if (host) onShown(host, () => void load());
}
