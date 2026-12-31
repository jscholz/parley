/**
 * @fileoverview Settings › Storage › Backups — the Parley box's encrypted
 * nightly backups (the box README "Backups"; server: proxy/parley/backup.ts,
 * which fronts the box's backup tool).
 *
 * What it shows: when the last backup ran and how big the backups are, whether
 * they are failing, where they are kept (on this machine only until a
 * destination is added — said plainly), and the verbs: Back up now, Download
 * backup, Show recovery key, add / remove a destination.
 *
 * The destination forms are rendered from the server's `destination_kinds`
 * (label, description, fields; a field marked secret is write-only, one marked
 * multiline is a text area — the rclone kind's pasted sign-in), so a new kind
 * needs no change here.
 *
 * Hidden entirely when the server has no backup tool (404): only the box has one.
 * Strip-only TS: no enums, parameter properties or namespaces.
 */
import { apiHost, apiUrl } from './apiBase.ts';
import { confirmDialog } from './confirmDialog.ts';
import { toast } from './toast.ts';
import { backupScheduleText } from './setupModel.ts';
import { downloadRecoveryKey } from './recoveryKeyFile.ts';

export interface KindField { id: string; label: string; placeholder?: string; secret?: boolean; required?: boolean; multiline?: boolean }
export interface DestinationKind {
  kind: string; label: string; description?: string; available: boolean;
  mounted?: boolean; unavailable_reason?: string; path?: string; fields: KindField[];
}
export interface Destination {
  id: string; kind: string; label: string; added_at?: string | null;
  last_copy_at?: string | null; last_ok_at?: string | null; ok?: boolean | null; error?: string | null;
  bytes?: number | null; copying?: boolean; warning?: string | null;
}
export interface HealthLine { level: 'OK' | 'WARN' | 'FAIL'; id: string; text: string }
export interface BackupStatus {
  available: boolean;
  enabled: boolean;
  schedule: { time: string; tz: string; next_at: string };
  retention: { daily: number; weekly: number; monthly: number };
  running: { phase: string; started_at: string; reason?: string } | null;
  last_run: { started_at?: string | null; finished_at?: string | null; ok: boolean; error?: string | null; reason?: string; warnings?: string[] } | null;
  last_success_at: string | null;
  stale_after_hours: number;
  repo: { bytes?: number | null; snapshots?: number | null; latest_at?: string | null };
  local_only: boolean;
  recovery_key: { exists: boolean; created_at?: string | null; acknowledged: boolean };
  destinations: Destination[];
  destination_kinds: DestinationKind[];
  health: { worst: 'OK' | 'WARN' | 'FAIL'; lines: HealthLine[] };
}

const POLL_MS = 3000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function btn(label: string, role: string, onClick: () => void, cls = 'cron-btn'): HTMLButtonElement {
  const b = el('button', cls, label);
  b.type = 'button';
  b.dataset.role = role;
  b.addEventListener('click', onClick);
  return b;
}

export function humanBytes(n: number | null | undefined): string {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0 B';
  if (v < 1024) return `${v} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(0)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

/** "3 min ago", "5 h ago", "2 days ago". */
export function agoText(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** When the next nightly run is, in the viewer's own clock. */
export function nextText(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = new Date(now); day.setHours(0, 0, 0, 0);
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - day.getTime()) / 86_400_000);
  return days <= 0 ? `today at ${time}` : days === 1 ? (d.getHours() < 6 ? `tonight at ${time}` : `tomorrow at ${time}`) : `${d.toLocaleDateString()} ${time}`;
}

/** The headline state, from the server's health lines (the same verdict Settings › Health shows). */
export function headline(st: BackupStatus, now = Date.now()): { tone: 'ok' | 'warn' | 'bad' | 'busy' | 'off'; title: string; detail: string } {
  if (st.running) return { tone: 'busy', title: 'Backing up…', detail: st.running.phase ? `${st.running.phase[0].toUpperCase()}${st.running.phase.slice(1)}` : '' };
  if (!st.enabled) return { tone: 'off', title: 'Backups are off', detail: 'Turned off on this box (PARLEY_BOX_BACKUPS=off).' };
  const fail = st.health.lines.filter((l) => l.level === 'FAIL');
  const age = st.last_success_at ? (now - Date.parse(st.last_success_at)) / 3_600_000 : null;
  if (fail.length) {
    const title = age === null ? 'No backup has succeeded yet'
      : age > st.stale_after_hours ? `No backup for ${Math.floor(age)} hours` : 'Backups need attention';
    return { tone: 'bad', title, detail: fail.map((l) => l.text).join(' · ') };
  }
  if (!st.last_success_at) return { tone: 'warn', title: 'No backup yet', detail: 'The first one runs a few minutes after the box starts, or now with Back up now.' };
  const warn = st.health.lines.filter((l) => l.level === 'WARN' && l.id !== 'recovery-key');
  return { tone: warn.length ? 'warn' : 'ok', title: `Last backup ${agoText(st.last_success_at, now)}`, detail: warn.map((l) => l.text).join(' · ') };
}

let status: BackupStatus | null = null;
let hostEl: HTMLElement | null = null;
let pollTimer: number | null = null;
let openForm: string | null = null;
let shownKey: string | null = null;

async function getJson(path: string, init?: RequestInit): Promise<any> {
  const r = await fetch(apiUrl(path), init);
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err: any = new Error(body?.message || body?.error || `HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return body;
}

export async function fetchStatus(): Promise<BackupStatus | null> {
  try { return await getJson('/api/parley/backup'); } catch { return null; }
}

/** The recovery key — the one call that returns a secret, and it says so in a header. */
export async function revealKey(): Promise<string> {
  const body = await getJson('/api/parley/backup/recovery-key', {
    method: 'POST', headers: { 'x-parley-intent': 'show-recovery-key', 'content-type': 'application/json' }, body: '{}',
  });
  return String(body.key || '');
}

export async function markKeySaved(): Promise<void> {
  await getJson('/api/parley/backup/recovery-key/saved', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
}

/** The key in large type, Copy and Download buttons and the "I saved it" confirmation.
 *  Shared by Settings and the setup wizard's recovery-key step. */
export function keyPanel(key: string, opts: { acknowledged: boolean; onSaved: () => Promise<void> | void; onHide?: () => void; confirmLabel?: string }): HTMLElement {
  const box = el('div', 'backup-key');
  box.dataset.role = 'recovery-key-panel';
  // Line breaks only between groups (after a dash), never inside one.
  const code = el('code', 'backup-key-code');
  key.split('-').forEach((g, i, all) => {
    code.append(document.createTextNode(i < all.length - 1 ? `${g}-` : g));
    if (i < all.length - 1) code.appendChild(document.createElement('wbr'));
  });
  code.dataset.role = 'recovery-key';
  box.appendChild(code);
  const row = el('div', 'backup-actions');
  row.appendChild(btn('Copy', 'copy-key', () => {
    void navigator.clipboard?.writeText(key).then(() => toast('Recovery key copied'), () => toast('Copy failed — select the key and copy it', 'err'));
  }));
  // A text file with the key, what it is for and the restore command, made
  // here from the key already on screen (no route serves the key as a file).
  row.appendChild(btn('Download', 'download-key', () => {
    try { downloadRecoveryKey(key, apiHost()); toast('Recovery key file saved — keep it away from the backups'); }
    catch { toast('Download failed — copy the key instead', 'err'); }
  }));
  box.appendChild(row);
  box.appendChild(el('p', 'hint', 'Keep it somewhere outside this box: a password manager, or printed and filed. '
    + 'Without it no backup can be restored — not by you, not by anyone. Type it back exactly as shown.'));
  if (!opts.acknowledged) {
    const label = el('label', 'backup-key-confirm');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.dataset.role = 'key-saved-check';
    label.append(cb, document.createTextNode(' I saved my recovery key somewhere safe'));
    box.appendChild(label);
    const done = btn(opts.confirmLabel || 'Done', 'key-saved', () => {
      done.disabled = true;
      Promise.resolve(opts.onSaved()).catch(() => { done.disabled = false; });
    }, 'cron-btn cron-btn-primary');
    done.disabled = true;
    cb.addEventListener('change', () => { done.disabled = !cb.checked; });
    box.appendChild(done);
  } else if (opts.onHide) {
    box.appendChild(btn('Hide', 'hide-key', opts.onHide));
  }
  return box;
}

function stopPolling(): void {
  if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null; }
}

function schedulePoll(): void {
  stopPolling();
  if (!status?.running || !hostEl?.isConnected) return;
  pollTimer = window.setTimeout(async () => {
    pollTimer = null;
    if (!hostEl?.isConnected) return;
    const fresh = await fetchStatus();
    if (fresh) { status = fresh; render(); }
  }, POLL_MS);
}

/** Mount (or refresh) the Backups block into `host`. Removes it when the server has no backups. */
export async function mount(host: HTMLElement): Promise<void> {
  hostEl = host;
  // A (re)load — Settings opened or closed, or after a change: the key leaves the DOM.
  shownKey = null;
  openForm = null;
  const fresh = await fetchStatus();
  status = fresh && fresh.available ? fresh : null;
  render();
}

function render(): void {
  const host = hostEl;
  if (!host) return;
  host.innerHTML = '';
  if (!status) { host.hidden = true; stopPolling(); return; }
  host.hidden = false;
  const st = status;
  const h = headline(st);
  host.dataset.state = h.tone;

  host.appendChild(el('div', 'settings-subhead', 'Backups'));

  if (!st.recovery_key.acknowledged && !shownKey) {
    const call = el('div', 'backup-callout');
    call.dataset.role = 'key-callout';
    call.appendChild(el('strong', '', 'Save your recovery key'));
    call.appendChild(el('p', '', 'Backups are encrypted with a recovery key. Without it they cannot be restored.'));
    call.appendChild(btn('Show recovery key', 'show-key', () => void showKey(false), 'cron-btn cron-btn-primary'));
    host.appendChild(call);
  }
  if (shownKey) {
    host.appendChild(keyPanel(shownKey, {
      acknowledged: st.recovery_key.acknowledged,
      onSaved: () => markKeySaved().then(async () => { shownKey = null; toast('Recovery key marked as saved'); await mount(host); },
        (e) => { toast(String(e?.message ?? e), 'err'); throw e; }),
      onHide: () => { shownKey = null; render(); },
    }));
  }

  const card = el('div', 'backup-status');
  card.dataset.tone = h.tone;
  card.dataset.role = 'backup-status';
  const dot = el('span', `status-dot ${h.tone === 'ok' ? 'status-dot-ok' : h.tone === 'bad' ? 'status-dot-bad' : h.tone === 'off' ? '' : 'status-dot-warn'}`);
  card.appendChild(dot);
  const text = el('div', 'backup-status-text');
  const title = el('div', 'backup-status-title', h.title);
  title.dataset.role = 'backup-title';
  text.appendChild(title);
  const facts: string[] = [];
  if (st.repo.bytes) facts.push(humanBytes(st.repo.bytes));
  if (st.repo.snapshots) facts.push(`${st.repo.snapshots} snapshot${st.repo.snapshots === 1 ? '' : 's'}`);
  if (st.enabled) facts.push(`next ${nextText(st.schedule.next_at)}`);
  if (facts.length) text.appendChild(el('div', 'hint', facts.join(' · ')));
  if (h.detail) {
    const d = el('div', h.tone === 'bad' ? 'backup-error' : 'hint', h.detail);
    d.dataset.role = 'backup-detail';
    text.appendChild(d);
  }
  card.appendChild(text);
  host.appendChild(card);

  if (st.local_only) {
    const where = el('div', 'backup-where');
    where.dataset.role = 'local-only';
    where.textContent = 'Kept on this machine only. That protects against mistakes and damaged files, '
      + 'not against losing or breaking the machine. Add a destination below, or download a copy.';
    host.appendChild(where);
  }

  const actions = el('div', 'backup-actions');
  const run = btn(st.running ? 'Backing up…' : 'Back up now', 'run', () => void runNow(run), 'cron-btn cron-btn-primary');
  run.disabled = !!st.running;
  actions.appendChild(run);
  const dl = btn('Download backup', 'download', () => void download());
  dl.disabled = !st.last_success_at && !st.repo.snapshots;
  actions.appendChild(dl);
  if (st.recovery_key.acknowledged && !shownKey) actions.appendChild(btn('Show recovery key', 'show-key', () => void showKey(true)));
  host.appendChild(actions);

  host.appendChild(destinationsBlock(st));

  const r = st.retention;
  host.appendChild(el('p', 'hint backup-foot',
    `${backupScheduleText(st.enabled, st.schedule?.time)}, encrypted. Kept: ${r.daily} daily, ${r.weekly} weekly, ${r.monthly} monthly. `
    + 'You can also ask your agent to copy backups somewhere.'));
  schedulePoll();
}

function destinationsBlock(st: BackupStatus): HTMLElement {
  const wrap = el('div', 'backup-dests');
  wrap.dataset.role = 'destinations';
  wrap.appendChild(el('div', 'backup-dests-head', 'Destinations'));
  for (const d of st.destinations) {
    const row = el('div', 'backup-dest');
    row.dataset.destination = d.id;
    row.dataset.ok = d.ok === false ? '0' : d.ok ? '1' : '';
    const t = el('div', 'backup-dest-text');
    t.appendChild(el('div', 'backup-dest-label', d.label));
    const s = el('div', d.ok === false && !d.copying ? 'backup-error' : 'hint', destinationLine(d));
    s.dataset.role = 'destination-state';
    t.appendChild(s);
    row.appendChild(t);
    row.appendChild(btn('Remove', 'remove-destination', () => void removeDest(d), 'cron-btn cron-btn-danger'));
    wrap.appendChild(row);
  }
  if (!st.destinations.length) wrap.appendChild(el('div', 'hint', 'None yet — every backup stays on this machine.'));

  for (const k of st.destination_kinds) {
    if (k.unavailable_reason === 'already added') continue;   // it is in the list above
    if (openForm === k.kind) { wrap.appendChild(destinationForm(k)); continue; }
    const add = el('div', 'backup-add');
    add.dataset.kind = k.kind;
    // "A folder on this computer" → "Add a folder on this computer"; names ("S3-compatible
    // storage", "Google Drive …") stay capitalised.
    const label = /^(A|An) /.test(k.label) ? k.label.charAt(0).toLowerCase() + k.label.slice(1) : k.label;
    const b = btn(`Add ${label}`, 'add-destination', () => {
      if (!k.fields.length) void addDestination(k, {});
      else { openForm = k.kind; render(); }
    });
    b.disabled = !k.available;
    add.appendChild(b);
    const unmountedFolder = k.kind === 'folder' && !k.mounted;
    const note = unmountedFolder ? (k.description || '') : !k.available && k.unavailable_reason ? k.unavailable_reason : (k.description || '');
    if (note) add.appendChild(el('div', 'hint', note));
    if (unmountedFolder) {
      const how = el('div', 'hint backup-howto');
      how.append(document.createTextNode(`None is mounted at ${k.path || '/backup-folder'}. To use one, add a line under volumes in compose.yaml: `),
        el('code', '', `- /srv/parley-backups:${k.path || '/backup-folder'}`),
        document.createTextNode(' and restart the box.'));
      add.appendChild(how);
    }
    wrap.appendChild(add);
  }
  return wrap;
}

/** One destination's state line: copying now / last copy failed (why) / copied when, how big. */
export function destinationLine(d: Destination, now = Date.now()): string {
  if (d.copying) return d.last_ok_at ? `Copying now… (last copy ${agoText(d.last_ok_at, now)})` : 'Copying now…';
  if (d.ok === false) return `Last copy failed ${agoText(d.last_copy_at, now)}: ${d.error || 'unknown error'}`;
  if (d.ok) return `Copied ${agoText(d.last_ok_at, now)}${d.bytes ? ` · ${humanBytes(d.bytes)}` : ''}${d.warning ? ` · ${d.warning}` : ''}`;
  return 'Added — the first copy runs with the next backup';
}

function destinationForm(k: DestinationKind): HTMLElement {
  const form = el('form', 'backup-form');
  form.dataset.kind = k.kind;
  form.autocomplete = 'off';
  form.appendChild(el('div', 'backup-form-title', k.label));
  if (k.description) form.appendChild(el('div', 'hint', k.description));
  const inputs: Record<string, HTMLInputElement | HTMLTextAreaElement> = {};
  for (const f of k.fields) {
    const label = el('label', 'backup-field');
    label.appendChild(el('span', '', f.label + (f.required ? '' : ' (optional)')));
    let inp: HTMLInputElement | HTMLTextAreaElement;
    if (f.multiline) {
      // A pasted block (rclone's sign-in). Write-only like a password field: sent once, never shown back.
      inp = el('textarea');
      inp.rows = 4;
    } else {
      inp = el('input');
      inp.type = f.secret ? 'password' : 'text';
    }
    inp.name = f.id;
    inp.dataset.field = f.id;
    inp.autocomplete = f.secret ? 'new-password' : 'off';
    inp.spellcheck = false;
    if (f.placeholder) inp.placeholder = f.placeholder;
    if (f.required) inp.required = true;
    inputs[f.id] = inp;
    label.appendChild(inp);
    form.appendChild(label);
  }
  const out = el('div', 'backup-form-status');
  out.setAttribute('aria-live', 'polite');
  form.appendChild(out);
  const row = el('div', 'backup-actions');
  const save = el('button', 'cron-btn cron-btn-primary', 'Check and add');
  save.type = 'submit';
  save.dataset.role = 'save-destination';
  row.appendChild(save);
  row.appendChild(btn('Cancel', 'cancel-destination', () => { openForm = null; render(); }));
  form.appendChild(row);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const values: Record<string, string> = {};
    for (const [id, inp] of Object.entries(inputs)) values[id] = inp.value.trim();
    save.disabled = true;
    out.className = 'backup-form-status hint';
    out.textContent = 'Checking the connection…';
    void addDestination(k, values).then((ok) => {
      if (!ok) { save.disabled = false; }
    }, () => { save.disabled = false; });
  });
  return form;
}

async function addDestination(k: DestinationKind, values: Record<string, string>): Promise<boolean> {
  try {
    const body = await getJson('/api/parley/backup/destinations', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: k.kind, ...values }),
    });
    openForm = null;
    toast(`Destination added${body?.note ? ` — ${body.note}` : ''}`);
    if (hostEl) await mount(hostEl);
    return true;
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    const out = hostEl?.querySelector(`.backup-form[data-kind="${k.kind}"] .backup-form-status`);
    if (out) { out.className = 'backup-form-status backup-error'; out.textContent = msg; (out as HTMLElement).dataset.role = 'form-error'; }
    else toast(`Could not add: ${msg}`, 'err');
    return false;
  }
}

async function removeDest(d: Destination): Promise<void> {
  const ok = await confirmDialog({
    title: 'Remove this destination?',
    body: `${d.label} will get no new copies. Backups already there stay there.`,
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    await getJson(`/api/parley/backup/destinations/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
    toast('Destination removed');
    if (hostEl) await mount(hostEl);
  } catch (e: any) { toast(String(e?.message ?? e), 'err'); }
}

async function runNow(b: HTMLButtonElement): Promise<void> {
  b.disabled = true;
  try {
    await getJson('/api/parley/backup/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    toast('Backup started');
  } catch (e: any) {
    toast(e?.status === 409 ? 'A backup is already running' : `Could not start: ${e?.message ?? e}`, e?.status === 409 ? undefined : 'err');
  }
  // The run takes its lock a moment after the 202: poll until it shows.
  for (let i = 0; i < 10; i++) {
    const fresh = await fetchStatus();
    if (fresh) status = fresh;
    if (status?.running) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  render();
}

async function download(): Promise<void> {
  const fresh = await fetchStatus();
  if (fresh) status = fresh;
  if (status?.running) { toast('A backup is running — download when it has finished'); render(); return; }
  // A one-use ticket first (asked for with an intent header a foreign page cannot
  // send), then the download itself as a plain navigation that streams to disk.
  let url = '';
  try {
    const r = await fetch(apiUrl('/api/parley/backup/download-ticket'), {
      method: 'POST', headers: { 'x-parley-intent': 'download-backup' },
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.url) throw new Error(j?.message || `HTTP ${r.status}`);
    url = String(j.url);
  } catch (e: any) {
    toast(`Could not start the download: ${e?.message ?? e}`);
    return;
  }
  const a = document.createElement('a');
  a.href = apiUrl(url);
  a.download = '';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast('Download started — keep the file and your recovery key in different places');
}

async function showKey(confirmFirst: boolean): Promise<void> {
  if (confirmFirst) {
    const ok = await confirmDialog({
      title: 'Show the recovery key?',
      body: 'Anyone who sees it and has a copy of your backups can read them. Make sure nobody is looking at your screen.',
      confirmLabel: 'Show',
    });
    if (!ok) return;
  }
  try {
    shownKey = await revealKey();
    render();
  } catch (e: any) { toast(`Could not show the key: ${e?.message ?? e}`, 'err'); }
}

/** Panel closed: drop the key from the DOM and stop polling. */
export function hide(): void {
  shownKey = null;
  openForm = null;
  stopPolling();
  if (hostEl) render();
}
