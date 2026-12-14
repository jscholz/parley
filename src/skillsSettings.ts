/**
 * @fileoverview Settings › Skills — everything the agent can load, searchable
 * and grouped by category (`GET /api/parley/skills`). A row opens the skill's
 * SKILL.md; the user's own skills can be edited there, the ones hermes
 * manages (built in, hub, external folders) are read-only and say why
 * (agentFileEditor.ts). Same screen as the native app's Skills, plus the file.
 */
import { type OpenFile, openAgentFile } from './agentFileEditor.ts';
import { el, getAdapter, group, note, onShown } from './insightsUi.ts';
import { type Skill, groupSkills, searchSkills, sourceLabel } from './skillsModel.ts';

let skills: Skill[] | null = null;
let query = '';
let openFile: OpenFile | null = null;
let loadedAt = 0;
let loading = false;

const listHost = () => document.getElementById('skills-list-view');
const fileHost = () => document.getElementById('skills-file-view');

function renderRows() {
  const host = document.getElementById('skills-groups');
  if (!host || !skills) return;
  host.innerHTML = '';
  const shown = searchSkills(skills, query);
  host.dataset.count = String(shown.length);
  for (const section of groupSkills(shown)) {
    const list = group(host, section.category);
    for (const skill of section.skills) {
      const row = el('button', 'ins-row skill-row');
      row.type = 'button';
      row.dataset.skill = skill.name;
      row.dataset.editable = String(!!skill.editable);
      const text = el('span', 'ins-row-text');
      const title = el('span', 'ins-row-title');
      title.appendChild(el('span', 'skill-name', skill.name));
      if (!skill.enabled) title.appendChild(el('span', 'ins-tag', 'Off'));
      const tag = sourceLabel(skill.source);
      if (tag) title.appendChild(el('span', 'ins-tag', tag));
      text.appendChild(title);
      if (skill.description) text.appendChild(el('span', 'ins-row-sub skill-desc', skill.description));
      row.appendChild(text);
      row.appendChild(el('span', 'ins-row-chevron', '›'));
      row.onclick = () => show(skill);
      list.appendChild(row);
    }
  }
  if (shown.length === 0) {
    const empty = el('div', 'ins-empty', query.trim() ? `No skill matches "${query.trim()}"` : 'No skills');
    empty.dataset.role = 'empty';
    host.appendChild(empty);
  }
}

function show(skill: Skill) {
  const list = listHost(); const file = fileHost();
  if (!list || !file) return;
  list.hidden = true;
  openFile = openAgentFile(file, { kind: 'skill', id: skill.name, title: skill.name }, {
    backLabel: 'Skills',
    onClosed: (changed) => {
      openFile = null;
      list.hidden = false;
      if (changed) void load(true);   // a saved description shows in the list
    },
  });
}

function render(host: HTMLElement) {
  host.innerHTML = '';
  const list = el('div');
  list.id = 'skills-list-view';
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'ins-search';
  search.id = 'skills-search';
  search.placeholder = `Search ${skills?.length ?? 0} skills`;
  search.setAttribute('aria-label', 'Search skills');
  search.autocomplete = 'off';
  search.value = query;
  search.oninput = () => { query = search.value; renderRows(); };
  list.appendChild(search);
  const groups = el('div', 'ins-groups');
  groups.id = 'skills-groups';
  list.appendChild(groups);
  host.appendChild(list);
  const file = el('div', 'file-view');
  file.id = 'skills-file-view';
  file.hidden = true;
  host.appendChild(file);
  renderRows();
}

/** Fetch + render. Leaves an open SKILL.md (and any edit in it) alone. */
export async function load(force = false): Promise<void> {
  const host = document.getElementById('skills-host');
  if (!host || loading || openFile?.isOpen()) return;
  if (!force && skills && Date.now() - loadedAt < 30_000) return;
  loading = true;
  try {
    const adapter = await getAdapter();
    const payload = await adapter.listSkills();
    loadedAt = Date.now();
    if (payload === null) { host.innerHTML = ''; note(host, 'This agent does not list its skills.'); skills = null; return; }
    skills = Array.isArray(payload?.data) ? payload.data : [];
    if (openFile?.isOpen()) return;
    // Keep the search box (and its focus) when only the rows changed.
    if (document.getElementById('skills-groups')) {
      const search = document.getElementById('skills-search') as HTMLInputElement | null;
      if (search) search.placeholder = `Search ${skills!.length} skills`;
      renderRows();
    } else render(host);
  } catch (e: any) {
    if (!skills) { host.innerHTML = ''; note(host, `Couldn't load skills: ${e?.message ?? e}`); }
  } finally {
    loading = false;
  }
}

export function init(): void {
  const host = document.getElementById('skills-host');
  if (host) onShown(host, () => void load());
}
