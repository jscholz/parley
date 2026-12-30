/**
 * @fileoverview Settings › Tasks — the agent's scheduled jobs from the
 * optional /v1/jobs extension (docs/ABSTRACT_AGENT_PROTOCOL.md "Optional
 * scheduled-jobs extension"), as a list that reads like a day and a page
 * per job. Same layout as the native app's Tasks screen; it replaced the
 * card-per-job "Cron" section (2026-12-14) and kept everything that could do.
 *
 * The list: filter chips (All / Live / Paused / Errors, with counts), then
 * the jobs grouped "Ran recently", "Later today", "Tomorrow", "Later",
 * "Paused" (tasksModel.ts). Under it, the fleet-wide "Model for all jobs"
 * (POST /v1/jobs/model): one action that repoints every job and clears
 * every per-job pin; shows the shared pin, or "Mixed" when jobs disagree.
 *
 * A job's page: status, schedule in words, next run, Run now / Pause, "Run
 * with note…", the link to the chat it reports to, its prompt, its
 * configuration (where it delivers and which model it is pinned to are
 * pickers; the agent supplies both option lists), the last run, History,
 * and Delete. Run now answers "did the button do anything?" with a RUN ROW
 * that appears at once, ticks while running, flips in place on the
 * `job_run` stream envelope, and opens a Console: the agent's own record of
 * the run, read live and stored nowhere on our side.
 *
 * Generic on purpose: nothing here encodes backend-specific concepts. An agent
 * without a scheduler returns 404 and the section says so.
 *
 * Same refresh policy as agentSettings.ts: load() on panel open and close.
 */

import { confirmDialog } from './confirmDialog.ts';
import { schemaLoading } from './agentSettings.ts';
import {
  type ConsoleLine, type ConsolePage, type DiagnosisFix, type FailureGroup, type JobDef, type JobOption, type JobsPayload,
  type RunDiagnosis, type RunView,
  SAME_CAUSE_LINE, bulkModelHeader, chatLinkFor, consolePrefix, failureGroupFor, formatConsoleTime, groupOptions,
  isRunActive, jobsSummary, mergeJob, modelsTriedText, runErrorText, runLabel, runMeta, runTone, withCurrentOption,
} from './cronJobsModel.ts';
import { backButton, choiceRow, el, fact, getAdapter, group, pageScroll, chevronEl } from './insightsUi.ts';
import {
  TASK_FILTERS, type TaskFilter, type TaskStatus, describeSchedule, filterCounts, filterTasks, groupTasks, isPaused,
  taskLine, taskStatus, tookWords, untilWords,
} from './tasksModel.ts';

let payload: JobsPayload | null = null;
let filter: TaskFilter = 'All';
/** The job whose page is open; null = the list. */
let openJobId: string | null = null;
/** A job to open as soon as the list has loaded (`/cron run <job>`). */
let pendingJobId: string | null = null;

const STATUS_TONE: Record<TaskStatus, string> = { Running: 'warn', Paused: 'muted', Error: 'bad', Active: 'ok' };

// Not a real model id — a placeholder <option> shown only when jobs
// disagree on their pin (cronJobsModel.bulkModelHeader's 'mixed' case).
// Re-selecting it from the dropdown is a no-op (see the onChange guard in
// renderBulkModelControl): it never reaches the endpoint as a value.
const BULK_MIXED = '__mixed__';

/** Console poll cadence while a run is active (ms). */
const CONSOLE_POLL_MS = 2_000;
/** Run-row clock cadence (ms). */
const TICK_MS = 1_000;
/** Wait after a run finishes before re-reading the job list (ms). */
const RELOAD_DEBOUNCE_MS = 800;
/** How long a fix link waits for the agent's settings rows to arrive (ms). */
const SETTINGS_WAIT_MS = 8_000;

type ConsoleState = {
  jobId: string;
  runId: string;
  after: number;
  timer: ReturnType<typeof setTimeout> | null;
  el: HTMLPreElement;
  done: boolean;
};
/** Open consoles by job id — one per card. Ephemeral: closing the card,
 *  switching runs or leaving the panel drops the lines. */
const consoles = new Map<string, ConsoleState>();
let tickTimer: ReturnType<typeof setInterval> | null = null;
let liveBound = false;

function select(id: string, options: JobOption[], value: string, onChange: (v: string) => void): HTMLSelectElement {
  const sel = el('select');
  sel.id = id;
  for (const [group, opts] of groupOptions(withCurrentOption(options, value))) {
    const og = document.createElement('optgroup');
    og.label = group;
    for (const o of opts) {
      const opt = document.createElement('option');
      opt.value = o.value; opt.textContent = o.label;
      og.appendChild(opt);
    }
    sel.appendChild(og);
  }
  sel.value = value;
  sel.onchange = () => onChange(sel.value);
  return sel;
}

function cardFor(jobId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`#task-detail .cron-job[data-cron-job="${CSS.escape(jobId)}"]`);
}

async function submit(job: JobDef, body: Record<string, unknown>, card: HTMLElement) {
  card.classList.add('cron-job-busy');
  editGen++;
  try {
    const adapter = await getAdapter();
    const updated: JobDef = await adapter.updateJob(job.id, body);
    editGen++;
    if (payload) payload.data = mergeJob(payload.data, updated);
    renderCard(updated, card);
    scheduleReload();   // a pause/model change can end a shared failure: the agent recomputes the groups
  } catch (e: any) {
    renderCard(job, card); // revert the controls to the last known state
    try { window.alert(`Couldn't update ${job.name}: ${e?.message ?? e}`); } catch {}
  } finally {
    card.classList.remove('cron-job-busy');
  }
}

/** Run now. The agent fires immediately and answers with the job view
 *  carrying `last_run`, so the run row is on screen before this returns.
 *  A 409 ("already running") is a notice on the card, not an alert. */
async function runNow(job: JobDef, card: HTMLElement, note?: string) {
  card.classList.add('cron-job-busy');
  editGen++;
  try {
    const adapter = await getAdapter();
    const updated: JobDef = await adapter.runJob(job.id, note ? { note } : {});
    editGen++;
    if (payload) payload.data = mergeJob(payload.data, updated);
    renderCard(updated, card);
    ensureTicking();
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (/409|already running/i.test(msg)) {
      renderCard(job, card, 'Already running — see the run row.');
    } else {
      try { window.alert(`Couldn't run ${job.name}: ${msg}`); } catch {}
    }
  } finally {
    card.classList.remove('cron-job-busy');
  }
}

async function deleteJob(job: JobDef, card: HTMLElement) {
  // Permanent and not undoable from here — always confirm.
  const ok = await confirmDialog({
    title: `Delete "${job.name}"?`, body: 'The scheduled job is removed from the agent. This cannot be undone.',
    confirmLabel: 'Delete job', danger: true,
  });
  if (!ok) return;
  card.classList.add('cron-job-busy');
  editGen++;
  try {
    const adapter = await getAdapter();
    await adapter.deleteJob(job.id);
    editGen++;
    if (payload) {
      payload.data = payload.data.filter((j) => j.id !== job.id);
      // Until the reload lands, never show a notice that still counts the deleted job.
      payload.failure_groups = (payload.failure_groups ?? []).filter((g) => !g.job_ids.includes(job.id));
    }
    closeConsole(job.id);
    showList();
    scheduleReload();
  } catch (e: any) {
    card.classList.remove('cron-job-busy');
    try { window.alert(`Couldn't delete ${job.name}: ${e?.message ?? e}`); } catch {}
  }
}

// ── run row ──────────────────────────────────────────────────────────

/** The compact status line for one run: dot · label · meta · actions.
 *  Used for the card's latest run and for every History entry. */
function renderRunRow(job: JobDef, run: RunView, opts: { latest: boolean }): HTMLElement {
  const row = el('div', 'cron-run');
  row.dataset.role = opts.latest ? 'latest-run' : 'history-run';
  row.dataset.runId = run.id;
  row.dataset.runStatus = run.status;
  row.dataset.tone = runTone(run);
  row.appendChild(el('span', 'cron-run-dot'));
  const label = el('span', 'cron-run-label', runLabel(run));
  label.dataset.role = 'run-label';
  row.appendChild(label);
  const meta = el('span', 'cron-run-meta', runMeta(run).join(' · '));
  meta.title = meta.textContent || '';
  row.appendChild(meta);
  const actions = el('span', 'cron-run-actions');
  if (run.console || isRunActive(run)) {
    const open = consoles.get(job.id)?.runId === run.id;
    const btn = el('button', 'cron-btn', open ? 'Hide console' : 'Console');
    btn.type = 'button'; btn.dataset.role = 'console-toggle';
    btn.onclick = () => {
      if (consoles.get(job.id)?.runId === run.id) closeConsole(job.id);
      else void openConsole(job, run);
    };
    actions.appendChild(btn);
  }
  const link = chatLinkFor(job);
  if (link && run.status === 'succeeded' && run.delivery?.status === 'delivered') {
    const a = el('a', 'cron-link', 'Open result');
    a.href = link.href; a.dataset.role = 'open-result';
    actions.appendChild(a);
  }
  if (run.status === 'failed' && opts.latest) {
    const retry = el('button', 'cron-btn', 'Retry');
    retry.type = 'button'; retry.dataset.role = 'retry';
    retry.onclick = () => { const card = cardFor(job.id); if (card) void runNow(job, card, run.note || undefined); };
    actions.appendChild(retry);
  }
  row.appendChild(actions);
  // On a job's page the latest run's cause is spelled out under "Last run";
  // the run row then keeps just its status line instead of repeating it.
  const text = opts.latest && run.diagnosis ? '' : runErrorText(run);
  if (text) {
    const err = el('div', 'cron-run-error', text);
    err.title = run.error || text;
    if (run.diagnosis) { err.dataset.role = 'run-diagnosis'; err.dataset.code = run.diagnosis.code; }
    row.appendChild(err);
  }
  return row;
}

// ── why it failed ────────────────────────────────────────────────────

/** Act on a diagnosis fix: open the settings row it names (the cron model
 *  row lives at the top of this section) or the job whose own model it is,
 *  and put the focus on the control. */
async function applyFix(fix: DiagnosisFix) {
  if (fix.job_id) {
    showJob(fix.job_id);
    const sel = document.getElementById(`cron-model-${fix.job_id}`) as HTMLElement | null;
    if (sel) focusControl(sel);
    return;
  }
  if (!fix.setting_key) return;
  if (openJobId !== null) showList();
  const ctl = await settingControl(fix.setting_key);
  if (!onTasksList()) return;   // the user moved on while we waited: never steal focus
  if (ctl) { focusControl(ctl); return; }
  // This agent has no such row: the fleet-wide picker is the next best place.
  const bulk = document.getElementById('cron-bulk-model-select');
  if (bulk && fix.setting_key === 'cron_model') focusControl(bulk);
}

/** Settings is open on the Tasks list (not a job page, not closed). */
function onTasksList(): boolean {
  const section = document.getElementById('settings-group-tasks');
  return openJobId === null && settingsOpen() && !!section && !section.hidden && !section.classList.contains('folded');
}

function settingsOpen(): boolean {
  return !!document.getElementById('settings')?.classList.contains('on');
}

/** The agent settings control for `id`. Waits only while a settings-schema
 *  load is actually in flight (bounded); once it has settled without the
 *  row, answers null at once. */
async function settingControl(id: string): Promise<HTMLElement | null> {
  const find = () => document.getElementById(`agent-set-${id}`) as HTMLElement | null;
  if (find() || !schemaLoading()) return find();
  await new Promise<void>((resolve) => {
    const done = () => { window.removeEventListener('agent-schema-settled', done); clearTimeout(t); resolve(); };
    const t = setTimeout(done, SETTINGS_WAIT_MS);
    window.addEventListener('agent-schema-settled', done);
  });
  return find();
}

function focusControl(ctl: HTMLElement) {
  const row = (ctl.closest('.row') as HTMLElement | null) ?? ctl;
  try { row.scrollIntoView({ block: 'center' }); } catch { /* old engines */ }
  try { ctl.focus({ preventScroll: true }); } catch { ctl.focus(); }
  row.classList.add('setting-flash');
  setTimeout(() => row.classList.remove('setting-flash'), 1600);
}

function fixButton(fix: DiagnosisFix | null | undefined): HTMLButtonElement | null {
  if (!fix || !(fix.setting_key || fix.job_id)) return null;
  const btn = el('button', 'cron-btn cron-btn-primary', fix.label);
  btn.type = 'button'; btn.dataset.role = 'fix';
  if (fix.setting_key) btn.dataset.setting = fix.setting_key;
  btn.onclick = () => { void applyFix(fix); };
  return btn;
}

/** Evidence + raw error, folded: the cause is the headline, the proof is one tap away. */
function evidenceDetails(diag: Pick<RunDiagnosis, 'evidence' | 'detail'>, rawError: string | null, summaryText: string): HTMLDetailsElement {
  const det = document.createElement('details');
  det.className = 'task-evidence';
  det.dataset.role = 'evidence';
  const sum = document.createElement('summary');
  sum.textContent = summaryText;
  det.appendChild(sum);
  if (diag.detail) det.appendChild(el('div', 'task-evidence-detail', diag.detail));
  if (rawError) det.appendChild(el('div', 'task-evidence-raw', `Error: ${rawError}`));
  if (diag.evidence?.length) det.appendChild(el('pre', 'task-evidence-lines', diag.evidence.join('\n')));
  return det;
}

/** ONE notice per group of jobs failing for the same reason (the agent
 *  computes the groups). Rows of the list then carry a short reference. */
function renderBanner() {
  const host = document.getElementById('tasks-banner-host');
  if (!host) return;
  host.innerHTML = '';
  const groups: FailureGroup[] = openJobId === null ? (payload?.failure_groups ?? []) : [];
  host.hidden = groups.length === 0;
  for (const g of groups) {
    const box = el('div', 'task-banner');
    box.dataset.role = 'failure-banner';
    box.setAttribute('role', 'status');
    box.dataset.group = g.id;
    if (g.code) box.dataset.code = g.code;
    const head = el('div', 'task-banner-head');
    const dot = el('span', 'task-dot');
    dot.dataset.tone = 'bad';
    head.appendChild(dot);
    const text = el('span', 'ins-row-text');
    text.appendChild(el('span', 'ins-row-title', g.title));
    const sum = el('span', 'task-banner-summary', g.summary);
    sum.dataset.role = 'banner-summary';
    text.appendChild(sum);
    head.appendChild(text);
    box.appendChild(head);
    const fix = fixButton(g.fix);
    if (fix) {
      fix.dataset.role = 'banner-fix';
      const actions = el('div', 'task-banner-actions');
      actions.appendChild(fix);
      box.appendChild(actions);
    }
    const since = g.since ? `Since ${dateTime(g.since)} · ` : '';
    const det = evidenceDetails(g, null, `${since}${g.count} jobs`);
    det.dataset.role = 'banner-more';
    const list = el('ul', 'task-banner-jobs');
    g.job_ids.forEach((id, i) => {
      const li = el('li');
      const a = el('button', 'cron-link task-banner-job', g.job_names[i] || id);
      a.type = 'button'; a.dataset.task = id;
      a.onclick = () => showJob(id);
      li.appendChild(a);
      list.appendChild(li);
    });
    det.insertBefore(list, det.children[1] ?? null);
    box.appendChild(det);
    host.appendChild(box);
  }
}

/** Replace just the run row of a card (keeps the console, note input and
 *  History open — a full card re-render would drop them). */
function refreshRunRow(job: JobDef) {
  const card = cardFor(job.id);
  if (!card) return;
  const host = card.querySelector<HTMLElement>('[data-role="run-host"]');
  if (!host) return;
  host.innerHTML = '';
  if (job.last_run) host.appendChild(renderRunRow(job, job.last_run, { latest: true }));
  paintStatus(card, job);
  // Run now / Run with note follow the run: disabled while one is active.
  const active = isRunActive(job.last_run);
  for (const b of card.querySelectorAll<HTMLButtonElement>('.cron-actions [data-role="run"], .cron-actions [data-role="run-with-note"]')) {
    b.disabled = active;
    b.title = active ? 'Already running' : (b.dataset.role === 'run' ? 'Fire this job now' : '');
  }
}

function paintStatus(card: HTMLElement, job: JobDef) {
  const status = taskStatus(job);
  card.dataset.state = status;
  const pill = card.querySelector<HTMLElement>('[data-role="status"]');
  if (pill) {
    pill.textContent = status;
    pill.className = `cron-pill cron-pill-${STATUS_TONE[status]}`;
  }
}

/** Tick the live clock on every active run row once a second. Stops
 *  itself when nothing is running. */
function ensureTicking() {
  if (tickTimer) return;
  tickTimer = setInterval(() => {
    let anyActive = false;
    for (const job of payload?.data ?? []) {
      if (!job.last_run || !isRunActive(job.last_run)) continue;
      anyActive = true;
      const card = cardFor(job.id);
      const label = card?.querySelector<HTMLElement>('[data-role="latest-run"] [data-role="run-label"]');
      if (label) label.textContent = runLabel(job.last_run);
    }
    if (!anyActive && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }, TICK_MS);
}

/** `job_run` envelope → update the matching job's latest run in place. */
function onJobRunEnvelope(ev: Event) {
  const env: any = (ev as CustomEvent).detail;
  const run: RunView | undefined = env?.run;
  const jobId: string | undefined = env?.job_id;
  if (!payload || !run || !jobId) return;
  const job = payload.data.find((j) => j.id === jobId);
  if (!job) return;
  // Only adopt a run that is the latest we know of (or newer).
  const cur = job.last_run;
  if (cur && cur.id !== run.id && cur.started_at && run.started_at && Date.parse(run.started_at) < Date.parse(cur.started_at)) {
    return;
  }
  job.last_run = run;
  if (openJobId === jobId) refreshRunRow(job);
  else if (openJobId === null) renderList();
  // A finished run can start or end a shared failure: the groups are the
  // agent's to compute, so ask for them again rather than guess here.
  if (!isRunActive(run) && (run.status === 'failed' || job.failure_group || payload.failure_groups?.length)) scheduleReload();
  if (isRunActive(run)) ensureTicking();
  const con = consoles.get(jobId);
  if (con && con.runId === run.id) void pollConsole(con, /*immediate*/ true);
}

let reloadTimer: ReturnType<typeof setTimeout> | null = null;
/** Coalesce run-finished refreshes (several jobs often finish together). */
function scheduleReload() {
  if (!settingsOpen()) return;   // opening Settings loads afresh
  if (reloadTimer) return;
  reloadTimer = setTimeout(() => { reloadTimer = null; void load(); }, RELOAD_DEBOUNCE_MS);
}

function bindLive() {
  if (liveBound) return;
  liveBound = true;
  window.addEventListener('parley:job-run', onJobRunEnvelope);
  // The cron/chat model rows change what unpinned jobs run on: re-read the jobs
  // (pickers' "Follow default (…)", the summary line).
  window.addEventListener('agent-setting-changed', (ev: Event) => {
    const id = (ev as CustomEvent).detail?.id;
    if (id === 'cron_model' || id === 'model') scheduleReload();
  });
}

// ── console ──────────────────────────────────────────────────────────

function appendConsoleLines(state: ConsoleState, lines: ConsoleLine[]) {
  const pre = state.el;
  const pinned = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
  for (const l of lines) {
    const row = el('div', 'cc-line');
    row.dataset.kind = l.kind;
    const ts = el('span', 'cc-ts', `${formatConsoleTime(l.ts)} `);
    const text = el('span', 'cc-text', `${consolePrefix(l.kind)} ${l.text}`);
    row.appendChild(ts); row.appendChild(text);
    pre.appendChild(row);
  }
  if (pinned) pre.scrollTop = pre.scrollHeight;
}

function setConsoleStatus(state: ConsoleState, text: string) {
  let st = state.el.querySelector<HTMLElement>('.cron-console-status');
  if (!text) { st?.remove(); return; }
  if (!st) { st = el('div', 'cron-console-status'); state.el.appendChild(st); }
  st.textContent = text;
  state.el.appendChild(st); // keep it last
}

async function pollConsole(state: ConsoleState, immediate = false) {
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  if (!consoles.has(state.jobId) || consoles.get(state.jobId) !== state) return;
  try {
    const adapter = await getAdapter();
    const page: ConsolePage = await adapter.getJobRunConsole(state.jobId, state.runId, state.after);
    if (consoles.get(state.jobId) !== state) return;
    if (page.lines?.length) {
      setConsoleStatus(state, '');
      appendConsoleLines(state, page.lines);
      state.after = page.next_after ?? state.after;
    }
    state.done = !!page.done;
    if (state.done) {
      setConsoleStatus(state, state.el.querySelector('.cc-line') ? '— end of run —' : 'No console recorded for this run.');
      return;
    }
    if (!state.el.querySelector('.cc-line')) setConsoleStatus(state, 'Waiting for the run to start…');
  } catch (e: any) {
    if (consoles.get(state.jobId) !== state) return;
    setConsoleStatus(state, `console unavailable: ${e?.message ?? e}`);
  }
  if (!state.done) state.timer = setTimeout(() => void pollConsole(state), immediate ? CONSOLE_POLL_MS : CONSOLE_POLL_MS);
}

async function openConsole(job: JobDef, run: RunView) {
  closeConsole(job.id);
  const card = cardFor(job.id);
  const host = card?.querySelector<HTMLElement>('[data-role="console-host"]');
  if (!host) return;
  const pre = el('pre', 'cron-console');
  pre.dataset.role = 'console';
  pre.dataset.runId = run.id;
  host.appendChild(pre);
  const state: ConsoleState = { jobId: job.id, runId: run.id, after: 0, timer: null, el: pre, done: false };
  consoles.set(job.id, state);
  refreshRunRow(job); // flips the button to "Hide console"
  setConsoleStatus(state, 'Loading…');
  await pollConsole(state, true);
}

function closeConsole(jobId: string) {
  const state = consoles.get(jobId);
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  state.el.remove();
  consoles.delete(jobId);
  const job = payload?.data.find((j) => j.id === jobId);
  if (job) refreshRunRow(job);
}

function closeAllConsoles() {
  for (const id of Array.from(consoles.keys())) closeConsole(id);
}

// ── history ──────────────────────────────────────────────────────────

async function loadHistory(job: JobDef, list: HTMLElement) {
  list.innerHTML = '';
  list.appendChild(el('li', 'hint', 'Loading…'));
  try {
    const adapter = await getAdapter();
    const res = await adapter.listJobRuns(job.id, 10);
    const rows: RunView[] = Array.isArray(res?.data) ? res.data : [];
    list.innerHTML = '';
    if (!rows.length) { list.appendChild(el('li', 'hint', 'No runs recorded yet.')); return; }
    for (const run of rows) {
      const li = el('li');
      li.appendChild(renderRunRow(job, run, { latest: false }));
      list.appendChild(li);
    }
  } catch (e: any) {
    list.innerHTML = '';
    list.appendChild(el('li', 'hint', `Couldn't load history: ${e?.message ?? e}`));
  }
}

// ── a job's page ─────────────────────────────────────────────────────

function dateTime(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function renderCard(job: JobDef, card: HTMLElement, notice?: string) {
  const consoleWasOpen = consoles.get(job.id);
  card.innerHTML = '';
  card.dataset.cronJob = job.id;
  const paused = isPaused(job);

  const top = el('div', 'task-top');
  const head = el('div', 'cron-job-head');
  head.appendChild(el('h3', 'cron-job-title task-title', job.name));
  const pill = el('span', 'cron-pill');
  pill.dataset.role = 'status';
  head.appendChild(pill);
  top.appendChild(head);
  const words = el('div', 'task-words', describeSchedule(job.schedule));
  words.dataset.role = 'schedule-words';
  top.appendChild(words);
  if (job.next_run_at && !paused) {
    const next = el('div', 'task-next', untilWords(job.next_run_at));
    next.dataset.role = 'next-run';
    top.appendChild(next);
    top.appendChild(el('div', 'task-next-at', `Next run · ${dateTime(job.next_run_at)}`));
  }
  card.appendChild(top);
  paintStatus(card, job);

  const actions = el('div', 'cron-actions task-actions');
  const run = el('button', 'cron-btn cron-btn-primary', 'Run now');
  run.type = 'button'; run.dataset.role = 'run';
  run.disabled = isRunActive(job.last_run);
  run.title = run.disabled ? 'Already running' : 'Fire this job now';
  run.onclick = () => void runNow(job, card);
  actions.appendChild(run);
  const toggle = el('button', 'cron-btn', paused ? 'Resume' : 'Pause');
  toggle.type = 'button'; toggle.dataset.role = 'toggle';
  toggle.title = paused ? 'Put this job back on its schedule' : 'Stop this job from running on its schedule';
  toggle.onclick = () => void submit(job, { enabled: paused }, card);
  actions.appendChild(toggle);
  const withNote = el('button', 'cron-btn', 'Run with note…');
  withNote.type = 'button'; withNote.dataset.role = 'run-with-note';
  withNote.disabled = run.disabled;
  actions.appendChild(withNote);
  const link = chatLinkFor(job);
  if (link) {
    const a = el('a', 'cron-link', link.label);
    a.href = link.href; a.dataset.role = 'chat-link';
    actions.appendChild(a);
  }
  card.appendChild(actions);

  // "Run with note…" reveals a one-line input: the note rides along as a
  // one-off addition to the prompt for this run only.
  const noteRow = el('div', 'cron-note-row');
  noteRow.hidden = true;
  const noteInput = document.createElement('input');
  noteInput.type = 'text'; noteInput.placeholder = 'One-off note for this run (e.g. "only Slack today")';
  noteInput.dataset.role = 'run-note';
  const noteGo = el('button', 'cron-btn cron-btn-primary', 'Run');
  noteGo.type = 'button'; noteGo.dataset.role = 'run-note-go';
  noteGo.onclick = () => { const n = noteInput.value.trim(); void runNow(job, card, n || undefined); };
  noteInput.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); noteGo.click(); } };
  noteRow.appendChild(noteInput); noteRow.appendChild(noteGo);
  card.appendChild(noteRow);
  withNote.onclick = () => { noteRow.hidden = !noteRow.hidden; if (!noteRow.hidden) noteInput.focus(); };
  if (notice) card.appendChild(el('div', 'hint cron-job-notice', notice));

  // Latest run — the feedback line. Empty host when the agent has no runs.
  const runHost = el('div');
  runHost.dataset.role = 'run-host';
  if (job.last_run) runHost.appendChild(renderRunRow(job, job.last_run, { latest: true }));
  card.appendChild(runHost);
  const consoleHost = el('div');
  consoleHost.dataset.role = 'console-host';
  card.appendChild(consoleHost);
  if (consoleWasOpen) {
    // A full re-render dropped the <pre>; re-home it if the run is the same.
    consoleHost.appendChild(consoleWasOpen.el);
  }

  if (job.prompt) {
    const promptList = group(card, 'Prompt');
    const pre = el('pre', 'task-prompt', job.prompt);
    pre.dataset.role = 'prompt';
    promptList.appendChild(pre);
  }

  const config = group(card, 'Configuration');
  fact(config, 'Schedule', job.schedule || '—', 'schedule').querySelector('.ins-fact-value')?.classList.add('ins-mono');
  const deliverSel = select(`cron-deliver-${job.id}`, payload?.options.deliver ?? [], job.deliver,
    (v) => void submit(job, { deliver: v }, card));
  deliverSel.dataset.role = 'deliver';
  fact(config, 'Deliver', deliverSel);
  const modelSel = select(`cron-model-${job.id}`, payload?.options.model ?? [], job.model,
    (v) => void submit(job, { model: v }, card));
  modelSel.dataset.role = 'model';
  fact(config, 'Model', modelSel);
  if (job.skills?.length) fact(config, 'Skills', job.skills.join(', '), 'skills');

  const lastAt = job.last_run?.finished_at || job.last_run?.started_at || job.last_run_at;
  if (lastAt) {
    const last = group(card, 'Last run');
    fact(last, 'When', dateTime(lastAt));
    fact(last, 'Result', job.last_run?.status || job.last_status || '—', 'last-result');
    const took = tookWords(job.last_run?.duration_ms);
    if (took && !isRunActive(job.last_run)) fact(last, 'Took', took);
    if (job.last_run && (job.last_run.model || job.last_run.models_tried?.length)) {
      fact(last, job.last_run.model_source === 'observed' ? 'Ran on' : 'Model', modelsTriedText(job.last_run), 'last-model');
    }
    const diag = job.last_run?.status === 'failed' ? job.last_run.diagnosis : null;
    const error = job.last_error || job.last_run?.error;
    if (diag) {
      const err = el('div', 'cron-job-error task-error', diag.summary);
      err.dataset.role = 'last-error';
      err.dataset.code = diag.code;
      last.appendChild(err);
      const fix = fixButton(diag.fix);
      if (fix) {
        const actions = el('div', 'task-error-actions');
        actions.appendChild(fix);
        last.appendChild(actions);
      }
      last.appendChild(evidenceDetails(diag, error || null, 'Details'));
    } else if (error) {
      const err = el('div', 'cron-job-error task-error', error);
      err.dataset.role = 'last-error';
      last.appendChild(err);
    }
  }

  // History: recent runs, fetched when opened.
  const hist = document.createElement('details');
  hist.className = 'cron-history';
  hist.dataset.role = 'history';
  const hsum = document.createElement('summary');
  hsum.textContent = 'History';
  hist.appendChild(hsum);
  const hlist = el('ul', 'cron-history-list');
  hist.appendChild(hlist);
  hist.addEventListener('toggle', () => { if (hist.open) void loadHistory(job, hlist); });
  card.appendChild(hist);

  const foot = el('div', 'task-foot');
  const del = el('button', 'cron-btn cron-btn-danger', 'Delete job');
  del.type = 'button'; del.dataset.role = 'delete';
  del.onclick = () => void deleteJob(job, card);
  foot.appendChild(del);
  card.appendChild(foot);
}

let scroll: ReturnType<typeof pageScroll> | null = null;

/** List vs a job's page. The section-level rows (the agent's "Tasks"
 *  settings, e.g. the cron model) belong to the list; a job page starts at
 *  its back button (styles: #settings-group-tasks[data-view="job"]). */
function setView(view: 'list' | 'job') {
  const section = document.getElementById('settings-group-tasks');
  if (section) section.dataset.view = view;
}

/** Open one job's page in place of the list. */
function showJob(jobId: string) {
  const job = payload?.data.find((j) => j.id === jobId);
  const detail = document.getElementById('task-detail');
  const list = document.getElementById('tasks-list-view');
  if (!job || !detail || !list) return;
  const entering = openJobId === null;
  if (openJobId !== jobId) closeAllConsoles();
  openJobId = jobId;
  detail.innerHTML = '';
  detail.appendChild(backButton('Tasks', showList));
  const card = el('div', 'cron-job task-detail');
  renderCard(job, card);
  detail.appendChild(card);
  list.hidden = true;
  detail.hidden = false;
  setView('job');
  renderBanner();
  if (entering) { scroll = pageScroll(detail); scroll.enter(); }
  if (isRunActive(job.last_run)) ensureTicking();
}

/** Back to the list (re-rendered: a job's status may have changed on its page). */
function showList() {
  const detail = document.getElementById('task-detail');
  const list = document.getElementById('tasks-list-view');
  const wasOpen = openJobId !== null;
  closeAllConsoles();
  openJobId = null;
  if (detail) { detail.hidden = true; detail.innerHTML = ''; }
  if (list) list.hidden = false;
  setView('list');
  renderCronBody();
  if (wasOpen) scroll?.leave();
}

/** Open Settings › Tasks on one job's page — now, or once the list has loaded. */
export function openJob(jobId: string): void {
  pendingJobId = jobId;
  if (payload?.data.some((j) => j.id === jobId)) { pendingJobId = null; showJob(jobId); }
}

// ── the list ─────────────────────────────────────────────────────────

function renderList() {
  const chipsHost = document.getElementById('tasks-chips');
  const host = document.getElementById('cron-jobs-host');
  if (!host || !payload) return;
  const jobs = payload.data;
  const counts = filterCounts(jobs);
  if (chipsHost) {
    chipsHost.innerHTML = '';
    chipsHost.appendChild(choiceRow('chips', 'task-filter', TASK_FILTERS.map((f) => ({ value: f, label: f, count: counts[f] })), filter,
      (f) => { filter = f; renderList(); }));
  }
  host.innerHTML = '';
  host.dataset.filter = filter;
  const now = new Date();
  const shown = filterTasks(jobs, filter);
  for (const section of groupTasks(shown, now)) {
    const list = group(host, section.title);
    for (const job of section.jobs) {
      const status = taskStatus(job);
      const row = el('button', 'ins-row task-row');
      row.type = 'button';
      row.dataset.task = job.id;
      row.dataset.status = status;
      const dot = el('span', 'task-dot');
      dot.dataset.tone = STATUS_TONE[status];
      row.appendChild(dot);
      const text = el('span', 'ins-row-text');
      text.appendChild(el('span', 'ins-row-title', job.name));
      const grouped = status !== 'Running' ? failureGroupFor(payload, job) : null;
      if (grouped) row.dataset.failureGroup = grouped.id;
      text.appendChild(el('span', 'ins-row-sub', status === 'Running' ? 'Running now'
        : grouped ? SAME_CAUSE_LINE : taskLine(job, section.title, now.getTime())));
      row.appendChild(text);
      row.appendChild(chevronEl());
      row.onclick = () => showJob(job.id);
      list.appendChild(row);
    }
  }
  if (shown.length === 0) {
    const empty = el('div', 'ins-empty', filter === 'Errors' ? 'No errors' : 'Nothing here');
    empty.dataset.role = 'empty';
    host.appendChild(empty);
  }
}

function setPlaceholder(host: HTMLElement, text: string) {
  const ph = host.querySelector<HTMLElement>('[data-cron-placeholder]');
  if (ph) { ph.textContent = text; ph.hidden = false; ph.style.display = ''; }
}

/** POST the new bulk pin and re-render EVERYTHING (the control, the
 *  summary, every card) from the single response — the contract's point:
 *  one response reflects every job's post-clear state, so nothing here
 *  re-derives what changed from the request we just sent. */
async function submitBulkModel(value: string, wrap: HTMLElement, label?: string) {
  // Blast-radius guard, same pattern as deleteJob's confirm (field
  // 2026-09-08: a single selection in this native <select> repointed all
  // 12 of the owner's jobs at an out-of-credit provider, and the failure
  // only surfaced the next morning when a job fired. A fleet-wide write
  // must be a deliberate second act, not one mouse release.) Tests accept
  // the dialog, as they do for delete.
  const n = payload?.data.length ?? 0;
  const target = label || (value ? value : 'the agent default');
  let ok = true;
  try {
    ok = window.confirm(
      `Point all ${n} scheduled job${n === 1 ? '' : 's'} at ${target}?\n\n`
      + 'This also clears any per-job model pin.',
    );
  } catch { /* no dialog available (tests/headless): proceed */ }
  if (!ok) { renderCronBody(); return; }   // re-render resets the <select> to the real state
  wrap.classList.add('cron-job-busy');
  editGen++;
  try {
    const adapter = await getAdapter();
    payload = await adapter.setAllJobsModel(value);
    editGen++;
    // "Model for all jobs" also rewrites cron.model: the row above must follow.
    void import('./agentSettings.ts').then((m) => m.load()).catch(() => {});
  } catch (e: any) {
    try { window.alert(`Couldn't change the model for all jobs: ${e?.message ?? e}`); } catch {}
  } finally {
    renderCronBody();
  }
}

/** "Model for all jobs" — the blast-radius-obvious control at the top of
 *  the Cron section. Shows the shared pin when every job agrees, or a
 *  non-selectable "Mixed" placeholder when they don't
 *  (cronJobsModel.bulkModelHeader decides which). Selecting a real value
 *  calls POST /v1/jobs/model and re-renders from its response. */
function renderBulkModelControl(host: HTMLElement) {
  host.innerHTML = '';
  if (!payload || payload.data.length === 0) return;
  const header = bulkModelHeader(payload.data);
  const options: JobOption[] = header.kind === 'mixed'
    ? [{ value: BULK_MIXED, label: 'Mixed — jobs use different models', group: 'Current' }, ...payload.options.model]
    : payload.options.model;
  const value = header.kind === 'mixed' ? BULK_MIXED : header.value;
  const wrap = el('div', 'cron-bulk-model');
  const ctl = el('label', 'cron-ctl');
  ctl.appendChild(document.createTextNode('Model for all jobs '));
  const sel = select('cron-bulk-model-select', options, value, (v) => {
    if (v === BULK_MIXED) return; // re-picking the placeholder is not a real submission
    // Pass the option's own label so the confirm names what the user saw
    // ("Follow default (…)"), not the raw picker value.
    const picked = options.find((o) => o.value === v);
    void submitBulkModel(v, wrap, picked?.label);
  });
  sel.dataset.role = 'bulk-model';
  ctl.appendChild(sel);
  wrap.appendChild(ctl);
  wrap.appendChild(el('div', 'hint cron-bulk-model-hint',
    'Sets every job at once and clears any individual pin. To override just one, open the job and pick its model.'));
  host.appendChild(wrap);
}

/** The one-line footer under the list: counts, running, failed today,
 *  next fire — plus the fleet default the unpinned jobs follow. */
function renderSummary() {
  const summary = document.getElementById('tasks-summary');
  if (!summary || !payload) return;
  summary.textContent = payload.data.length
    ? `${jobsSummary(payload.data)} · unpinned jobs follow the agent default (${payload.default_model || 'unset'})` : '';
}

/** Rebuild the list (chips, groups, summary, the bulk-model control) from
 *  the current `payload`. Shared by load(), every bulk-model submit and
 *  the way back from a job's page, so all render off one response shape. */
function renderCronBody() {
  const bulkHost = document.getElementById('cron-bulk-model-host');
  const host = document.getElementById('cron-jobs-host');
  if (!host) return;
  if (bulkHost) renderBulkModelControl(bulkHost);
  renderBanner();
  const empty = !payload || payload.data.length === 0;
  const chips = document.getElementById('tasks-chips');
  if (chips) chips.hidden = empty;
  if (empty) { host.innerHTML = ''; renderSummary(); return; }
  renderList();
  renderSummary();
  if (payload!.data.some((j) => isRunActive(j.last_run))) ensureTicking();
  try { window.dispatchEvent(new CustomEvent('cron-jobs-loaded', { detail: { count: payload!.data.length } })); } catch {}
}

/** Bumped by every edit (before and after its request): a job-list read
 *  that started under an older generation is stale and gets re-done. */
let editGen = 0;
let loadInFlight: Promise<void> | null = null;
let loadQueued = false;

/** Fetch + render, single-flight: calls during a load collapse into one
 *  trailing load; a read overtaken by an edit is discarded and re-read. */
export function load(): Promise<void> {
  if (loadInFlight) { loadQueued = true; return loadInFlight; }
  loadInFlight = (async () => {
    do { loadQueued = false; await loadOnce(); } while (loadQueued);
  })().finally(() => { loadInFlight = null; });
  return loadInFlight;
}

/** One fetch + render. Idempotent; errors leave the previous render in place.
 *  A job's page stays open across a refresh (the panel reloads on open and
 *  close) and is redrawn from the fresh data. */
async function loadOnce() {
  bindLive();
  const host = document.getElementById('cron-jobs-host');
  const section = document.getElementById('settings-group-tasks');
  if (!host || !section) return;
  const adapter = await getAdapter();
  if (!adapter?.listJobs) return;
  let fresh: JobsPayload | null;
  const gen = editGen;
  try { fresh = await adapter.listJobs(); } catch { return; }
  if (gen !== editGen) { loadQueued = true; return; }   // an edit landed meanwhile: this read is stale
  payload = fresh;
  const ph = section.querySelector<HTMLElement>('[data-cron-placeholder]');
  if (fresh === null || fresh.data.length === 0) {
    setPlaceholder(section, fresh === null ? 'This agent does not expose scheduled jobs.' : 'No scheduled jobs yet.');
    if (openJobId !== null) showList(); else renderCronBody();
    return;
  }
  // `.row` is display:flex, which beats the `hidden` attribute — hide explicitly.
  if (ph) { ph.hidden = true; ph.style.display = 'none'; }
  const wanted = pendingJobId ?? openJobId;
  pendingJobId = null;
  if (wanted && fresh.data.some((j) => j.id === wanted)) {
    const card = openJobId === wanted ? cardFor(wanted) : null;
    // Typing a note or reading the console: leave the page alone, only the status moves.
    if (card && (consoles.has(wanted) || card.contains(document.activeElement))) refreshRunRow(fresh.data.find((j) => j.id === wanted)!);
    else showJob(wanted);
    return;
  }
  if (openJobId !== null) showList(); else renderCronBody();
}
