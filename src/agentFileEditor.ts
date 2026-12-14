/**
 * @fileoverview One of the agent's own text files — a skill's SKILL.md or a
 * built-in memory file — shown as a page inside a settings section, with a
 * plain-text editor for the ones that may be edited.
 *
 * The agent owns the files (backends/hermes/plugin/parley_route_agent_files.py):
 * it says whether a file is editable and why not, and a save is a
 * compare-and-swap on the hash it handed out with the content. If the file
 * changed in between (the agent wrote a memory, another tab saved), the save
 * is refused with 409: the editor says so and keeps the text until the user
 * reloads. Unsaved text is never dropped silently — Cancel, Back, closing the
 * panel and leaving the page all ask first.
 */
import { confirmDialog } from './confirmDialog.ts';
import { backButton, el, getAdapter, pageScroll, when } from './insightsUi.ts';
import { addCloseGuard, closeSettings } from './settings.ts';
import { sourceLabel, splitFrontmatter } from './skillsModel.ts';
import { toast } from './toast.ts';
import { miniMarkdown } from './util/markdown.ts';

export interface AgentFileRef { kind: 'memory' | 'skill'; id: string; title: string }

interface AgentFile {
  content: string;
  hash: string;
  editable: boolean;
  name?: string;
  file?: string;
  label?: string;
  description?: string;
  source?: string;
  read_only_reason?: string | null;
  path?: string;
  size?: number;
  modified_at?: number | null;
  char_count?: number;
  char_limit?: number | null;
  max_bytes?: number;
}

export interface OpenFile {
  /** Leave the page. Asks first when there are unsaved edits; resolves false if the user stays. */
  close(): Promise<boolean>;
  isOpen(): boolean;
}

const DISCARD = { title: 'Discard your changes?', body: 'Your edits to this file have not been saved.', confirmLabel: 'Discard changes', cancelLabel: 'Keep editing', danger: true };

/** hermes counts memory against its budget entry by entry, joined by "\n§\n", padding dropped. */
function memoryChars(text: string): number {
  return text.split('\n§\n').map((e) => e.trim()).filter(Boolean).join('\n§\n').length;
}

/** Show `ref` in `host` (the list it came from is hidden by the caller). */
export function openAgentFile(host: HTMLElement, ref: AgentFileRef, opts: { backLabel: string; onClosed: (changed: boolean) => void }): OpenFile {
  let file: AgentFile | null = null;
  let editing = false;
  let conflict = false;
  let saving = false;
  let open = true;
  let changed = false;
  let asking = false;
  let area: HTMLTextAreaElement | null = null;
  const scroll = pageScroll(host);

  const dirty = () => editing && !!file && !!area && area.value !== file.content;
  const unload = (e: BeforeUnloadEvent) => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('beforeunload', unload);

  async function confirmDiscard(): Promise<boolean> {
    if (!dirty()) return true;
    if (asking) return false;
    asking = true;
    try { return await confirmDialog(DISCARD); } finally { asking = false; }
  }

  // Esc, the ×, a backdrop tap or a swipe-down would take the panel away with the edits in it.
  const removeGuard = addCloseGuard(() => {
    if (!dirty()) return true;
    if (!asking) void confirmDiscard().then((ok) => { if (ok) { renderView(); closeSettings(); } });
    return false;
  });

  function finish() {
    open = false;
    window.removeEventListener('beforeunload', unload);
    removeGuard();
    host.innerHTML = '';
    host.hidden = true;
    scroll.leave();
    opts.onClosed(changed);
  }

  async function close(): Promise<boolean> {
    if (!open) return true;
    if (!(await confirmDiscard())) return false;
    finish();
    return true;
  }

  function header(): HTMLElement {
    const head = el('div', 'file-head');
    const titleRow = el('div', 'file-title-row');
    titleRow.appendChild(el('h3', 'file-title', ref.title));
    const tag = ref.kind === 'skill' ? sourceLabel(file?.source) : '';
    if (tag) titleRow.appendChild(el('span', 'ins-tag', tag));
    if (file && !file.editable) {
      const ro = el('span', 'ins-tag', 'Read-only');
      ro.dataset.role = 'read-only';
      titleRow.appendChild(ro);
    }
    head.appendChild(titleRow);
    if (file?.description) head.appendChild(el('div', 'file-desc', file.description));
    const bits = [file?.path, file?.modified_at ? `changed ${when(file.modified_at)}` : ''].filter(Boolean);
    if (bits.length) head.appendChild(el('div', 'file-meta', bits.join(' · ')));
    if (file && !file.editable && file.read_only_reason) head.appendChild(el('div', 'hint file-reason', file.read_only_reason));
    return head;
  }

  function budget(text: string): HTMLElement | null {
    if (ref.kind !== 'memory' || !file?.char_limit) return null;
    const used = memoryChars(text);
    const line = el('div', 'file-budget', `${used.toLocaleString()} of ${file.char_limit.toLocaleString()} characters`
      + (used > file.char_limit ? ' — over the limit: the agent cannot add to this file until it is shorter' : ''));
    line.dataset.role = 'budget';
    line.classList.toggle('over', used > file.char_limit);
    return line;
  }

  function page(...children: (HTMLElement | null)[]) {
    host.innerHTML = '';
    host.dataset.file = `${ref.kind}:${ref.id}`;
    host.dataset.mode = editing ? 'edit' : 'view';
    host.appendChild(backButton(opts.backLabel, () => void close()));
    for (const child of children) if (child) host.appendChild(child);
  }

  function renderView() {
    editing = false; conflict = false; area = null;
    if (!file) return;
    const actions = el('div', 'file-actions');
    if (file.editable) {
      const edit = el('button', 'cron-btn cron-btn-primary', 'Edit');
      edit.type = 'button'; edit.dataset.role = 'edit';
      edit.onclick = renderEdit;
      actions.appendChild(edit);
    }
    const body = el('div', 'file-body');
    body.dataset.role = 'file-body';
    if (!file.content.trim()) {
      body.appendChild(el('div', 'ins-empty', 'This file is empty.'));
    } else if (ref.kind === 'skill') {
      const { frontmatter, body: text } = splitFrontmatter(file.content);
      if (frontmatter) body.appendChild(el('pre', 'file-front', frontmatter));
      const md = el('div', 'doc-drawer-content file-markdown');
      md.innerHTML = miniMarkdown(text);
      md.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((a) => { a.target = '_blank'; a.rel = 'noopener'; });
      body.appendChild(md);
    } else {
      body.appendChild(el('pre', 'file-plain', file.content));
    }
    page(header(), budget(file.content), file.editable ? actions : null, body);
  }

  function renderEdit() {
    if (!file) return;
    editing = true; conflict = false;
    const text = document.createElement('textarea');
    text.className = 'file-editor';
    text.dataset.role = 'editor';
    text.spellcheck = false;
    text.setAttribute('autocapitalize', 'off');
    text.setAttribute('autocorrect', 'off');
    text.setAttribute('aria-label', `Edit ${ref.title}`);
    text.value = file.content;
    area = text;

    const status = el('div', 'file-status');
    status.dataset.role = 'editor-status';
    status.setAttribute('role', 'status');
    const save = el('button', 'cron-btn cron-btn-primary', 'Save');
    save.type = 'button'; save.dataset.role = 'save';
    const cancel = el('button', 'cron-btn', 'Cancel');
    cancel.type = 'button'; cancel.dataset.role = 'cancel';
    const reload = el('button', 'cron-btn', 'Reload');
    reload.type = 'button'; reload.dataset.role = 'reload';
    reload.hidden = true;
    let count = budget(text.value);

    const sync = () => {
      save.disabled = saving || conflict || !dirty();
      save.textContent = saving ? 'Saving…' : 'Save';
      reload.hidden = !conflict;
      host.dataset.dirty = String(dirty());
      const fresh = budget(text.value);
      if (count && fresh) { count.replaceWith(fresh); count = fresh; }
    };
    const say = (message: string, tone: '' | 'err' = '') => {
      status.textContent = message;
      status.dataset.tone = tone;
    };

    const doSave = async () => {
      if (!file || saving || conflict || !dirty()) return;
      saving = true; say(''); sync();
      try {
        const adapter = await getAdapter();
        file = await adapter.agentFile(ref, { content: text.value, base_hash: file.hash });
        changed = true;
        saving = false;
        toast(`Saved ${file?.file || file?.name || ref.title}`);
        renderView();
        return;
      } catch (e: any) {
        saving = false;
        if (e?.status === 409) {
          conflict = true;
          host.dataset.conflict = 'true';
          say('This file changed elsewhere since you opened it, so it was not saved. Reload to see the current version — your text stays here until you do.', 'err');
        } else {
          say(`Not saved: ${e?.message ?? e}`, 'err');
        }
      }
      sync();
    };

    text.addEventListener('input', sync);
    text.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void doSave(); }
    });
    save.onclick = () => void doSave();
    cancel.onclick = async () => { if (await confirmDiscard()) { delete host.dataset.conflict; renderView(); } };
    reload.onclick = async () => {
      if (!(await confirmDialog({ ...DISCARD, title: 'Load the current version?', body: 'Your unsaved text will be replaced by the file as it is now.', confirmLabel: 'Discard and reload' }))) return;
      editing = false;
      delete host.dataset.conflict;
      await load();
    };

    const bar = el('div', 'file-actions file-edit-actions');
    bar.appendChild(save); bar.appendChild(cancel); bar.appendChild(reload);
    page(header(), count, text, status, bar);
    sync();
    text.focus({ preventScroll: true });
  }

  async function load() {
    page(el('div', 'hint ins-note', 'Loading…'));
    try {
      const adapter = await getAdapter();
      file = await adapter.agentFile(ref);
      if (!open) return;
      renderView();
    } catch (e: any) {
      if (!open) return;
      const fail = el('div', 'hint ins-note', `Couldn't open ${ref.title}: ${e?.message ?? e}`);
      fail.dataset.role = 'file-error';
      page(fail);
    }
  }

  host.hidden = false;
  scroll.enter();
  void load();
  return { close, isOpen: () => open };
}
