/**
 * Setup wizard — "connect a model", then voice, then (on the Parley box)
 * memory, then notifications.
 *
 * Renders from ONE document, GET /api/parley/setup/status: the agent's chat
 * slot and its connection options (docs/ABSTRACT_AGENT_PROTOCOL.md "Optional
 * setup extension"), plus Parley's own speech slot. Nothing here knows a
 * provider: an option is a label, a kind and a list of fields.
 *
 * It opens by itself ONLY when the document says needs_setup (a box with no
 * working chat model, or the in-tree stub still on its echo model). A working
 * install never sees it; Settings › Agent › "Model connection" opens the same
 * component to change or repair a connection.
 *
 * Memory (the Parley box only, when the status document has a `memory` part):
 * how long-term memory embeds text. The box's embedding tool declares the
 * options, as the audio bridge declares the voice ones; a change of model runs
 * on the box as a job (download, re-index, swap), so the step shows its
 * progress and Settings › Agent › Memory carries on showing it.
 *
 * Slots are data (SLOTS below): each names where its state and options live
 * in the document and how to connect. Adding one (live voice is planned) is
 * an entry there, not another screen.
 *
 * Gate semantics: sending a message while setup is needed does NOT error —
 * main.ts calls gateIfNeeded() first; the wizard opens and the text stays in
 * the composer. Escape or the backdrop hides the wizard but keeps the gate
 * armed; "Not now" is the opt-out for this session.
 *
 * Secrets typed here go out in one POST body and are dropped from the DOM as
 * soon as the screen changes; nothing is kept in storage.
 *
 * DOM is built here (not index.html) so the feature lives in one module.
 */
import { apiUrl } from './apiBase.ts';
import { diag } from './util/log.ts';
import * as speechCapabilities from './speechCapabilities.ts';
import { icon } from './ui/icons.ts';
import { isNativeShell, openExternal } from './native/externalLinks.ts';
import { hasNativePush } from './notifications/nativeModel.ts';
import { getPermission } from './notifications/permission.ts';
import { getActiveSubscription, isPushSupported, subscribe as pushSubscribe } from './notifications/subscription.ts';
import {
  collectValues, countdown, flowSettled, groupOptions, isIos, memoryGroups, memoryJobActive, memoryJobFraction, memoryJobLine,
  liveTestView, memorySpecLine, valuesForPreset, memorySummary, notificationState, requiredFields, slotSummary,
  speechConnected, speechGroups, speechSummary, statusNeedsSetup, backupScheduleText,
} from './setupModel.ts';
import type { LiveTestResult, MemoryConfirm, MemoryStatus, NotificationState, OptionGroup, SetupFlow, SetupOption, SetupPreset, SetupStatus, SlotState } from './setupModel.ts';
import * as backups from './backupSettings.ts';

const POLL_MS = 1500;
const MAX_WAIT_MS = 20 * 60_000;

// ── slots ────────────────────────────────────────────────────────────

type SlotId = 'chat' | 'speech' | 'memory';

interface SlotDef {
  id: SlotId;
  title: string;
  lead: string;
  /** Title and lead when opened alone from Settings. */
  manageTitle: string;
  manageLead: string;
  optional: boolean;
  primary: string;
  /** After a connection: stay on the list (several things to connect, each
   *  shown as connected) instead of moving to the next step. */
  stays: boolean;
  /** The one connection this slot holds, for the "Now" line (chat). */
  state: (s: SetupStatus) => SlotState | null | undefined;
  /** The option cards, grouped, as the server declares them. */
  groups: (s: SetupStatus) => OptionGroup[];
  /** True when the slot has something connected. */
  connected: (s: SetupStatus) => boolean;
  /** Start connecting; resolves with a Flow (possibly already settled).
   *  `group` is the card's group — for speech, the slot being filled.
   *  `decision` answers a Flow's `confirm` (memory: keep or rebuild). */
  connect: (option: SetupOption, values: Record<string, string>, model: string, group: OptionGroup | null, decision?: string) => Promise<SetupFlow>;
  /** What a card says when the option runs now / is being switched to. */
  stateLabels?: { current: string; pending: string };
  /** The one-tap button on a card whose key is already saved. */
  savedKeyLabel?: string;
}

const SLOTS: SlotDef[] = [
  {
    id: 'chat', title: 'Connect a model', optional: false, primary: 'Connect', stays: false,
    lead: 'Parley needs a model to talk to. Pick how you want to connect one.',
    manageTitle: 'Model connection',
    manageLead: 'Change how Parley reaches its model, or repair a connection that stopped working.',
    state: (s) => s.chat,
    groups: (s) => groupOptions(s.options),
    connected: (s) => s.chat?.status === 'ready',
    connect: (option, values, model) => post('/connect', { option_id: option.id, values, ...(model ? { model } : {}) }),
  },
  {
    id: 'speech', title: 'Voice', optional: true, primary: 'Save', stays: true,
    lead: 'Optional. Add as many as you like: speech to text, reading replies aloud, live voice. Switch between them later from the call button or in Settings.',
    manageTitle: 'Voice services',
    manageLead: 'Add as many as you like: speech to text, reading replies aloud, live voice. Switch between them from the call button or in Settings.',
    state: () => null,
    groups: (s) => speechGroups(s.speech),
    connected: (s) => speechConnected(s.speech),
    connect: async (option, values, _model, group) => {
      const r = await post('/speech', { slot: group?.id, option_id: option.id, values });
      // The save answers with what speech can do now: Settings and the call
      // menu follow at once (speechSettingsUi.ts).
      if (r.speech?.effective) speechCapabilities.set(r.speech.effective);
      const what = (group?.title || 'voice').toLowerCase();
      // connected: the audio service runs it now. saved: it starts at its next restart.
      let message = r.state === 'connected'
        ? `${option.label} connected for ${what}.`
        : `${option.label} saved for ${what}.`;
      if (r.warning) message += ` ${r.warning}`;
      else if (r.verified === false && values.api_key) message += ' The key was saved without being checked.';
      return { flow_id: null, status: 'done', message };
    },
  },
  {
    id: 'memory', title: 'Memory', optional: true, primary: 'Use this', stays: true,
    lead: 'Memory uses exactly one embedding source. Pick one; the default works on any computer, and you can change it later in Settings.',
    manageTitle: 'Memory',
    manageLead: 'Memory uses exactly one embedding source. Picking another replaces it and re-indexes the memories you already have.',
    stateLabels: { current: 'In use', pending: 'Switching' },
    state: () => null,
    groups: (s) => memoryGroups(s.memory),
    connected: (s) => !!s.memory?.active,
    connect: async (option, values, model, _group, decision) => {
      // A decision answers the box's own question: it echoes the confirm token the
      // box issued with it (review finding 3), so no other request can authorise
      // sending the memories to a new endpoint.
      const confirm = decision ? memoryConfirmTokens.get(option.id) : undefined;
      const r = await post('/memory', {
        option_id: option.id, values, ...(model ? { model } : {}),
        ...(decision ? { reindex: decision } : {}), ...(confirm ? { confirm } : {}),
      });
      if (r.needs_confirm) {
        const c = r.needs_confirm as MemoryConfirm;
        if (c.confirm) memoryConfirmTokens.set(option.id, c.confirm); else memoryConfirmTokens.delete(option.id);
        return { flow_id: null, status: 'waiting', confirm: c };
      }
      memoryConfirmTokens.delete(option.id);
      return { flow_id: null, status: 'done', message: String(r.message || 'Saved.') };
    },
  },
];

/** The confirm token of the memory question on screen, per option (finding 3). */
const memoryConfirmTokens = new Map<string, string>();

const RESTART_NOTE = 'Saved. The audio service has to restart before the new choice is used.';

type StepId = SlotId | 'notifications' | 'backup' | 'done';
type Mode = 'first-run' | 'manage';

// ── state ────────────────────────────────────────────────────────────

let status: SetupStatus | null = null;
let completedThisSession = false;
let overlay: HTMLElement | null = null;
let mode: Mode = 'first-run';
let step: StepId = 'chat';
let steps: StepId[] = ['chat'];
let gateNote = '';
let banner = '';
let liveCancel: (() => void) | null = null;
let ticker: number | null = null;
/** Polls the memory status while a change of model runs and its step is on screen. */
let memoryTimer: number | null = null;
let notificationsOn = false;
/** The box's backups (src/backupSettings.ts): their recovery key is shown once, here,
 *  until the person confirms they saved it. null = no backups on this server. */
let backupInfo: { keySaved: boolean; enabled: boolean; time: string | null } | null = null;

async function refreshBackupInfo(): Promise<void> {
  const st = await backups.fetchStatus();
  backupInfo = st && st.available
    ? { keySaved: st.recovery_key.acknowledged, enabled: st.enabled !== false, time: st.schedule?.time || null }
    : null;
}

/** True while setup is needed — the composer holds sends. */
export function needsSetup(): boolean {
  return statusNeedsSetup(status) && !completedThisSession;
}

/** Composer hook: true when the send should be HELD (wizard opens; the
 *  text stays in the composer). False = proceed normally. */
export function gateIfNeeded(): boolean {
  if (!needsSetup()) return false;
  gateNote = 'Connect a model first. Your message is kept in the box below.';
  show('first-run');
  return true;
}

async function fetchStatus(detail = false): Promise<SetupStatus | null> {
  try {
    const r = await fetch(apiUrl(`/api/parley/setup/status${detail ? '?detail=1' : ''}`));
    if (!r.ok) return null;
    const doc = await r.json();
    return doc && typeof doc === 'object' ? doc : null;
  } catch { return null; }
}

/** Fetch status; auto-open when setup is needed. Fail-open: any error
 *  means no gate (a broken probe must never lock a working install). */
export async function init(): Promise<void> {
  [status] = await Promise.all([fetchStatus(), refreshBackupInfo()]);
  if (statusNeedsSetup(status) && (status?.options || []).length > 0) {
    diag('[setup] no working chat model — offering the setup wizard');
    show('first-run');
  }
}

/** Settings › Agent › "Model connection" / "Voice services" / "Memory": the one step, alone. */
export async function openFromSettings(which: SlotId = 'chat'): Promise<void> {
  const fresh = await fetchStatus(which === 'chat');
  if (fresh) status = fresh;
  if (!status) return;
  const slot = SLOTS.find((s) => s.id === which)!;
  if (!slot.groups(status).length) return;
  gateNote = '';
  show('manage', which);
}

// ── HTTP ─────────────────────────────────────────────────────────────

async function post(path: string, body: unknown): Promise<any> {
  const r = await fetch(apiUrl(`/api/parley/setup${path}`), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.message || (typeof data?.error === 'string' ? data.error : '') || `Request failed (${r.status})`);
  return data;
}

async function pollFlow(flow: SetupFlow, onUpdate: (f: SetupFlow) => void): Promise<SetupFlow> {
  let cur = flow;
  let cancelled = false;
  let wake: (() => void) | null = null;
  liveCancel = () => {
    cancelled = true;
    wake?.();
    if (flow.flow_id) void fetch(apiUrl(`/api/parley/setup/flows/${encodeURIComponent(flow.flow_id)}/cancel`), { method: 'POST' }).catch(() => {});
  };
  const started = Date.now();
  let misses = 0;
  try {
    while (!cancelled && !flowSettled(cur) && Date.now() - started < MAX_WAIT_MS) {
      await new Promise<void>((r) => { wake = r; setTimeout(r, POLL_MS); });
      wake = null;
      if (cancelled) break;
      try {
        const r = await fetch(apiUrl(`/api/parley/setup/flows/${encodeURIComponent(String(flow.flow_id))}`));
        if (r.status === 404) { cur = { ...cur, status: 'error', error: 'This attempt expired. Start again.' }; break; }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        cur = await r.json();
        misses = 0;
        onUpdate(cur);
      } catch {
        // A dropped poll is not a failed sign-in; give up only after a run of them.
        if (++misses >= 8) cur = { ...cur, status: 'error', error: 'Lost contact with the server. Check the connection and try again.' };
      }
    }
  } finally { liveCancel = null; }
  if (cancelled && !flowSettled(cur)) return { ...cur, status: 'cancelled' };
  if (!flowSettled(cur)) return { ...cur, status: 'error', error: 'Timed out waiting. Start again.' };
  return cur;
}

// ── DOM helpers ──────────────────────────────────────────────────────

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(cls: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function glyph(name: Parameters<typeof icon>[0], size = 18): HTMLSpanElement {
  const s = el('span', 'setup-glyph');
  s.innerHTML = icon(name, { size });
  return s;
}

/** Open a provider page away from the app (never navigate the app itself). */
async function openLink(url: string): Promise<void> {
  if (isNativeShell()) { await openExternal(url); return; }
  window.open(url, '_blank', 'noopener,noreferrer');
}

function card(): HTMLElement { return overlay!.querySelector('.setup-card') as HTMLElement; }

function stopLive(): void {
  liveCancel?.();
  liveCancel = null;
  if (ticker !== null) { clearInterval(ticker); ticker = null; }
  if (memoryTimer !== null) { clearTimeout(memoryTimer); memoryTimer = null; }
}

// ── shell ────────────────────────────────────────────────────────────

function show(m: Mode, manageStep: SlotId = 'chat'): void {
  mode = m;
  banner = '';
  if (m === 'manage') { steps = manageStep === 'chat' ? ['chat', 'done'] : [manageStep]; step = manageStep; }
  else {
    steps = ['chat', 'speech', ...(memoryGroups(status?.memory).length ? ['memory' as StepId] : []), 'notifications',
      ...(backupInfo && !backupInfo.keySaved ? ['backup' as StepId] : []), 'done'];
    // Re-opened after the model was connected (hidden mid-way): carry on.
    step = needsSetup() ? 'chat' : (step === 'chat' ? 'speech' : step);
  }
  if (!overlay) {
    overlay = el('div', 'setup-overlay');
    overlay.setAttribute('data-setup-wizard', '');
    const c = el('div', 'setup-card');
    c.setAttribute('role', 'dialog');
    c.setAttribute('aria-modal', 'true');
    c.setAttribute('aria-labelledby', 'setup-title');
    overlay.appendChild(c);
    // Backdrop / Escape hide the wizard; the gate stays armed.
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) hide(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && overlay && !overlay.hidden) { e.stopPropagation(); hide(); }
    }, true);
    document.body.appendChild(overlay);
  }
  overlay.hidden = false;
  overlay.dataset.mode = m;
  render();
}

function hide(): void {
  stopLive();
  if (overlay) overlay.hidden = true;
}

function finish(): void {
  completedThisSession = true;
  hide();
  step = 'chat';
  window.dispatchEvent(new CustomEvent('parley:setup-changed'));
  (document.getElementById('composer-input') as HTMLTextAreaElement | null)?.focus();
}

function advance(note = ''): void {
  stopLive();
  banner = note;
  const i = steps.indexOf(step);
  step = steps[Math.min(i + 1, steps.length - 1)];
  render();
}

function header(title: string, lead: string): HTMLElement {
  const h = el('div', 'setup-head');
  const numbered: StepId[] = steps.filter((s) => s !== 'done');
  const idx = numbered.indexOf(step);
  if (mode === 'first-run' && idx >= 0 && numbered.length > 1) {
    const prog = el('div', 'setup-progress');
    prog.setAttribute('aria-label', `Step ${idx + 1} of ${numbered.length}`);
    prog.appendChild(el('span', 'setup-progress-text', `Step ${idx + 1} of ${numbered.length}`));
    const dots = el('span', 'setup-progress-dots');
    numbered.forEach((_, n) => dots.appendChild(el('i', n < idx ? 'is-done' : n === idx ? 'is-current' : '')));
    prog.appendChild(dots);
    h.appendChild(prog);
  }
  const t = el('h2', 'setup-title', title);
  t.id = 'setup-title';
  h.appendChild(t);
  if (lead) h.appendChild(el('p', 'setup-lead', lead));
  return h;
}

function noteBox(text: string, tone: 'info' | 'ok' | 'error'): HTMLElement {
  const n = el('div', `setup-note setup-note-${tone}`);
  if (tone === 'error') n.setAttribute('role', 'alert');
  if (tone === 'ok') n.appendChild(glyph('done', 16));
  n.appendChild(el('span', '', text));
  return n;
}

function footer(...buttons: (HTMLElement | null)[]): HTMLElement {
  const f = el('div', 'setup-foot');
  for (const b of buttons) if (b) f.appendChild(b);
  return f;
}

function render(): void {
  if (!overlay || !status) return;
  stopLive();
  const c = card();
  c.innerHTML = '';
  c.scrollTop = 0;
  c.dataset.step = step;
  if (step === 'notifications') { void renderNotifications(c); return; }
  if (step === 'backup') { void renderRecoveryKey(c); return; }
  if (step === 'done') { renderDone(c); return; }
  renderSlot(c, SLOTS.find((s) => s.id === step)!);
}

// ── a slot: options → form / sign-in code ────────────────────────────

function renderSlot(c: HTMLElement, slot: SlotDef): void {
  const groups = slot.groups(status!);
  const usable = groups.flatMap((g) => g.options).filter((o) => o.available !== false);
  // One group with one way in: the list would be a single row, so show its form.
  if (groups.length === 1 && usable.length === 1 && usable[0].kind !== 'device-code') { renderForm(c, slot, usable[0], false, groups[0]); return; }
  c.dataset.view = 'options';
  const state = slot.state(status!);
  const manage = mode === 'manage';
  c.appendChild(header(manage ? slot.manageTitle : slot.title, manage ? slot.manageLead : slot.lead));
  if (gateNote) c.appendChild(noteBox(gateNote, 'info'));
  if (banner) c.appendChild(noteBox(banner, 'ok'));
  if (manage && state) {
    const cur = el('div', 'setup-current');
    cur.dataset.status = state.status;
    cur.appendChild(el('span', 'setup-current-label', 'Now'));
    cur.appendChild(el('span', 'setup-current-value', slotSummary(state) || 'Nothing connected'));
    c.appendChild(cur);
    if (state.status === 'error' && state.detail) c.appendChild(noteBox(state.detail, 'error'));
  }
  if (slot.id === 'speech' && status!.speech?.source === 'fallback' && status!.speech.detail) {
    const n = noteBox(status!.speech.detail, 'info');
    n.dataset.role = 'fallback-note';
    c.appendChild(n);
  }
  if (slot.id === 'speech' && status!.speech?.restart_required) {
    const n = noteBox(RESTART_NOTE, 'info');
    n.dataset.role = 'restart-note';
    c.appendChild(n);
  }
  if (slot.id === 'memory') { c.appendChild(memoryHead()); watchMemoryJob(c); }
  const list = el('div', 'setup-groups');
  if (slot.id === 'memory') {
    // One embedding source at a time: a choose-one list, not add-a-service cards.
    list.setAttribute('role', 'radiogroup');
    list.setAttribute('aria-label', 'Embedding source');
    list.classList.add('is-choose-one');
  }
  for (const group of groups) {
    const sec = el('section', 'setup-group');
    sec.dataset.group = group.id;
    sec.appendChild(el('h3', 'setup-group-title', group.title));
    if (group.usage) {
      const how = el('p', 'setup-hint', group.usage);
      how.dataset.role = 'usage';
      sec.appendChild(how);
    }
    const rows = el('div', 'setup-options');
    for (const o of group.options) rows.appendChild(optionRow(c, slot, group, o));
    sec.appendChild(rows);
    list.appendChild(sec);
  }
  c.appendChild(list);
  c.appendChild(footer(...listFooter(slot)));
}

/** The quiet lines under a card's title: what it is, what it cannot do
 *  (the server's own sentences), and any note it carries. */
function optionText(o: SetupOption, withNote: boolean): HTMLElement {
  const text = el('span', 'setup-option-text');
  const label = el('span', 'setup-option-label', o.label);
  if (o.recommended) {
    const rec = el('span', 'setup-option-rec', 'Recommended');
    rec.dataset.role = 'recommended';
    label.append(' ', rec);
  }
  text.appendChild(label);
  if (o.description) text.appendChild(el('span', 'setup-option-desc', o.description));
  for (const line of o.caveats || []) {
    const cv = el('span', 'setup-option-desc setup-option-note', line);
    cv.dataset.role = 'caveat';
    text.appendChild(cv);
  }
  if (withNote && o.note) text.appendChild(el('span', 'setup-option-desc setup-option-note', o.note));
  return text;
}

/** One option card.
 *  - Available: opens its form (or the sign-in screen), with the chevron;
 *    says "Connected" when the service runs it, "Saved" when it starts at
 *    the next restart.
 *  - Its key is already saved for another slot: one button, no retyping.
 *  - Declared but not available: a plain, visibly disabled row with the
 *    server's note — not a button, so it cannot be opened. */
function optionRow(c: HTMLElement, slot: SlotDef, group: OptionGroup, o: SetupOption): HTMLElement {
  if (slot.id === 'memory') return choiceRow(c, slot, group, o);
  if (o.available === false) {
    const row = el('div', 'setup-option is-unavailable');
    row.dataset.option = o.id;
    row.setAttribute('aria-disabled', 'true');
    row.append(optionText(o, false), el('span', 'setup-option-tag', o.note || 'Not available yet'));
    return row;
  }
  if (o.key_saved && !o.state) {
    const row = el('div', 'setup-option has-saved-key');
    row.dataset.option = o.id;
    const text = optionText(o, true);
    const saved = el('span', 'setup-option-desc setup-option-saved', 'Key saved');
    text.appendChild(saved);
    const go = async (decision?: string): Promise<void> => {
      use.disabled = true;
      gateNote = ''; banner = '';
      let flow: SetupFlow;
      try { flow = await slot.connect(o, {}, '', group, decision); }
      catch (e: any) { flow = { flow_id: null, status: 'error', error: e?.message || 'Could not save.' }; }
      if (!overlay || overlay.hidden || !row.isConnected) return;
      if (flow.confirm) {
        row.parentElement?.parentElement?.querySelector(`[data-confirm-for="${o.id}"]`)?.remove();
        const box = confirmBox(flow.confirm, (d) => { box.remove(); void go(d); }, () => { box.remove(); use.disabled = false; });
        box.dataset.confirmFor = o.id;
        row.parentElement?.after(box);
        return;
      }
      if (flow.status === 'done') { await connected(slot, flow.message || 'Saved.'); return; }
      use.disabled = false;
      saved.textContent = flow.error || 'Could not save.';
      saved.classList.add('is-error');
    };
    const use = button('setup-btn setup-option-use', slot.savedKeyLabel || 'Use for this too', () => { void go(); });
    use.dataset.role = 'use-saved';
    row.append(text, use);
    return row;
  }
  const row = button('setup-option', '', () => {
    gateNote = ''; banner = '';
    if (o.kind === 'device-code') renderDevice(c, slot, o);
    else renderForm(c, slot, o, true, group, !!o.state);
  });
  row.dataset.option = o.id;
  row.appendChild(optionText(o, true));
  if (o.state) {
    row.dataset.connected = o.state === 'current' ? '1' : 'pending';
    const on = el('span', 'setup-option-on');
    if (o.state === 'current') on.append(glyph('done', 16), el('span', '', slot.stateLabels?.current || 'Connected'));
    else on.append(el('span', '', slot.stateLabels?.pending || 'Saved'));
    row.appendChild(on);
  }
  row.appendChild(glyph('chevronRight', 18));
  return row;
}

/** The empty / filled circle at the start of a choose-one row. */
function radioMark(): HTMLElement {
  const m = el('span', 'setup-radio');
  m.setAttribute('aria-hidden', 'true');
  return m;
}

/** One row of a choose-one list (memory: exactly one embedding source).
 *  The source in use (or being switched to) is the checked one. Tapping
 *  another opens its form, whose "Use this" replaces the current source
 *  (same confirm / re-index as before); a row whose key is already saved
 *  switches at once, through the same confirm. */
function choiceRow(c: HTMLElement, slot: SlotDef, group: OptionGroup, o: SetupOption): HTMLElement {
  const checked = !!o.state;
  const row = el('button', 'setup-option setup-choice') as HTMLButtonElement;
  row.type = 'button';
  row.dataset.option = o.id;
  row.setAttribute('role', 'radio');
  row.setAttribute('aria-checked', String(checked));
  row.appendChild(radioMark());
  if (o.available === false) {
    row.classList.add('is-unavailable');
    row.setAttribute('aria-disabled', 'true');
    row.append(optionText(o, false), el('span', 'setup-option-tag', o.note || 'Not available yet'));
    return row;
  }
  const text = optionText(o, true);
  row.appendChild(text);
  if (o.state) {
    row.dataset.connected = o.state === 'current' ? '1' : 'pending';
    row.appendChild(el('span', 'setup-option-on', o.state === 'current' ? (slot.stateLabels?.current || 'In use') : (slot.stateLabels?.pending || 'Switching')));
  }
  if (o.key_saved && !o.state) {
    row.classList.add('has-saved-key');
    row.dataset.role = 'use-saved';
    const saved = el('span', 'setup-option-desc setup-option-saved', 'Key saved · tap to use it');
    text.appendChild(saved);
    const go = async (decision?: string): Promise<void> => {
      row.disabled = true;
      gateNote = ''; banner = '';
      let flow: SetupFlow;
      try { flow = await slot.connect(o, {}, '', group, decision); }
      catch (e: any) { flow = { flow_id: null, status: 'error', error: e?.message || 'Could not save.' }; }
      if (!overlay || overlay.hidden || !row.isConnected) return;
      if (flow.confirm) {
        row.parentElement?.parentElement?.querySelector(`[data-confirm-for="${o.id}"]`)?.remove();
        const box = confirmBox(flow.confirm, (d) => { box.remove(); void go(d); }, () => { box.remove(); row.disabled = false; });
        box.dataset.confirmFor = o.id;
        row.parentElement?.after(box);
        return;
      }
      if (flow.status === 'done') { await connected(slot, flow.message || 'Saved.'); return; }
      row.disabled = false;
      saved.textContent = flow.error || 'Could not save.';
      saved.classList.add('is-error');
    };
    row.addEventListener('click', () => { void go(); });
    return row;
  }
  row.addEventListener('click', () => {
    gateNote = ''; banner = '';
    renderForm(c, slot, o, true, group, checked);
  });
  return row;
}

/** Footer of an option list. A slot that keeps its list after connecting
 *  (speech) offers the way on once something is connected. */
function listFooter(slot: SlotDef): HTMLElement[] {
  if (slot.stays && slot.connected(status!)) {
    const manage = mode === 'manage';
    const go = button('setup-btn setup-btn-primary', manage ? 'Done' : 'Continue', () => { if (manage) hide(); else advance(); });
    go.dataset.role = 'continue';
    return [go];
  }
  return [skipButton(slot)];
}

function skipButton(slot: SlotDef): HTMLElement {
  if (mode === 'manage') return button('setup-btn setup-btn-quiet', 'Close', hide);
  if (slot.optional) {
    const b = button('setup-btn setup-btn-quiet', 'Skip', () => advance());
    b.dataset.role = 'skip';
    return b;
  }
  const label = status?.source === 'stub' ? 'Keep the demo agent for now' : 'Not now';
  const b = button('setup-btn setup-btn-quiet', label, () => { completedThisSession = true; hide(); });
  b.dataset.role = 'not-now';
  return b;
}

function backButton(c: HTMLElement, slot: SlotDef): HTMLElement {
  const b = button('setup-back', '', () => { stopLive(); c.innerHTML = ''; renderSlot(c, slot); });
  b.append(glyph('back', 18), el('span', '', 'All options'));
  b.dataset.role = 'back';
  return b;
}

function renderForm(c: HTMLElement, slot: SlotDef, option: SetupOption, canGoBack: boolean, group: OptionGroup | null = null, replacing = false): void {
  c.innerHTML = '';
  c.dataset.view = 'form';
  if (canGoBack) c.appendChild(backButton(c, slot));
  // A speech form says which slot it fills: the same service can sit under two.
  const title = canGoBack ? (slot.id === 'speech' && group ? `${option.label} for ${group.title.toLowerCase()}` : option.label) : slot.title;
  c.appendChild(header(title, canGoBack ? (option.description || '') : slot.lead));
  if (banner) c.appendChild(noteBox(banner, 'ok'));
  for (const line of [...(option.caveats || []), ...(option.note ? [option.note] : [])]) {
    const p = el('p', 'setup-hint', line);
    p.dataset.role = 'form-note';
    c.appendChild(p);
  }
  if (replacing && slot.id === 'memory') {
    c.appendChild(el('p', 'setup-hint', option.state === 'pending' ? 'Memory is switching to this now.'
      : option.fields.length ? 'Memory uses this now. Saving here replaces its settings; the same model and size keep your memories as they are.'
      : 'Memory uses this now.'));
  } else if (slot.id === 'memory') {
    const now = memorySpecLine(status?.memory?.active);
    const p = el('p', 'setup-hint', now ? `Memory uses ${now} now. Using this replaces it: memory has one embedding source at a time.`
      : 'Using this replaces the current embedding source: memory has one at a time.');
    p.dataset.role = 'memory-replaces';
    c.appendChild(p);
  } else if (replacing) {
    c.appendChild(el('p', 'setup-hint', option.kind === 'endpoint'
      ? 'A server is already saved. Saving here replaces all of its settings.'
      : 'A key is already saved. Enter a new one to replace it.'));
  }

  const form = el('form', 'setup-form');
  form.noValidate = true;
  const inputs = new Map<string, HTMLInputElement | HTMLSelectElement>();
  /** Each field's text input, kept while a preset swaps in a picker. */
  const textInputs = new Map<string, HTMLInputElement>();
  const choices = option.model_choices || [];
  const hasModelField = option.fields.some((f) => f.name === 'model');
  const listId = `setup-models-${option.id}`;

  for (const f of option.fields) {
    const wrap = el('label', 'setup-field');
    const top = el('span', 'setup-field-top');
    top.appendChild(el('span', 'setup-field-label', f.label));
    if (f.help_url) {
      const help = el('a', 'setup-link', f.type === 'secret' ? 'Get a key' : 'Help');
      help.href = f.help_url; help.target = '_blank'; help.rel = 'noopener noreferrer';
      top.appendChild(help);
    }
    wrap.appendChild(top);
    const inp = el('input', 'setup-input');
    inp.name = f.name;
    inp.type = f.type === 'secret' ? 'password' : f.type === 'url' ? 'url' : 'text';
    inp.autocomplete = f.type === 'secret' ? 'new-password' : 'off';
    inp.spellcheck = false;
    inp.setAttribute('autocapitalize', 'none');
    inp.setAttribute('autocorrect', 'off');
    if (f.type === 'url') inp.inputMode = 'url';
    if (f.placeholder) inp.placeholder = f.placeholder;
    if (f.required) inp.required = true;
    if (f.name === 'model') {
      inp.setAttribute('list', listId);
      if (option.default_model) inp.value = option.default_model;
    }
    wrap.appendChild(inp);
    inputs.set(f.name, inp);
    textInputs.set(f.name, inp);
    form.appendChild(wrap);
  }

  /** A preset's choices for a field turn its text box into a picker (a
   *  server with a fixed set of voices); another preset turns it back. */
  const useChoices = (name: string, choices: Array<{ id: string; label: string }> | undefined, value: string): void => {
    const text = textInputs.get(name);
    if (!text) return;
    const cur = inputs.get(name)!;
    if (choices && choices.length) {
      const sel = el('select', 'setup-input');
      sel.name = name;
      sel.dataset.choicesFor = name;
      for (const c of choices) { const o = el('option', '', c.label); o.value = c.id; sel.appendChild(o); }
      sel.value = choices.some((c) => c.id === value) ? value : choices[0].id;
      cur.replaceWith(sel);
      inputs.set(name, sel);
    } else if (cur !== text) {
      cur.replaceWith(text);
      inputs.set(name, text);
      text.value = value;
    }
  };

  // Presets: ready-made values (a hosted server's address and model). The
  // one in use can make an optional field required (its key).
  let preset: SetupPreset | null = null;
  if (option.presets?.length) {
    const bar = el('div', 'setup-presets');
    bar.appendChild(el('span', 'setup-field-label', 'Fill in for'));
    for (const p of option.presets) {
      const b = button('setup-btn setup-preset', p.label, () => {
        const current: Record<string, string> = {};
        inputs.forEach((i, k) => { current[k] = i.value; });
        // Another server: its key is not this one's (duplex #3).
        const next = valuesForPreset(option.fields, preset, p, current, option.presets || []);
        preset = p;
        for (const [name, value] of Object.entries(next)) {
          const inp = inputs.get(name);
          if (inp && inp.value !== value) inp.value = value;
        }
        // Placeholders and pickers belong to the preset that set them.
        for (const f of option.fields) {
          const text = textInputs.get(f.name)!;
          text.placeholder = p.placeholders?.[f.name] ?? f.placeholder ?? '';
          useChoices(f.name, p.choices?.[f.name], p.values?.[f.name] ?? inputs.get(f.name)!.value);
        }
        clearTest();
        bar.querySelectorAll('.setup-preset').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        const need = (p.requires || []).map((n) => inputs.get(n)).find((i) => i && !i.value);
        (need || inputs.values().next().value)?.focus({ preventScroll: true });
      });
      b.dataset.preset = p.id;
      b.setAttribute('aria-pressed', 'false');
      bar.appendChild(b);
      if (p.help_url) {
        const help = el('a', 'setup-link', `${p.label} guide`);
        help.href = p.help_url; help.target = '_blank'; help.rel = 'noopener noreferrer';
        bar.appendChild(help);
      }
    }
    form.insertBefore(bar, form.firstChild);
  }

  // The model: a short list when the backend offers one; a datalist when the
  // option has its own model field (filled from the server for an endpoint).
  let modelSelect: HTMLSelectElement | null = null;
  const datalist = el('datalist');
  datalist.id = listId;
  for (const m of choices) { const o = el('option'); o.value = m; datalist.appendChild(o); }
  if (hasModelField) form.appendChild(datalist);
  else if (choices.length > 1) {
    const wrap = el('label', 'setup-field');
    wrap.appendChild(el('span', 'setup-field-label', 'Model'));
    modelSelect = el('select', 'setup-input');
    for (const m of choices) {
      const o = el('option', '', m); o.value = m;
      if (m === option.default_model) o.selected = true;
      modelSelect.appendChild(o);
    }
    wrap.appendChild(modelSelect);
    form.appendChild(wrap);
  } else if (option.default_model) {
    form.appendChild(el('p', 'setup-hint', `Starts on ${option.default_model}. You can pick another model in Settings afterwards.`));
  }

  const out = el('div', 'setup-status');
  out.setAttribute('aria-live', 'polite');
  form.appendChild(out);

  const submit = el('button', 'setup-btn setup-btn-primary', slot.primary);
  submit.type = 'submit';
  submit.dataset.role = 'connect';
  let findModels: HTMLButtonElement | null = null;
  if (option.kind === 'endpoint' && hasModelField && slot.id === 'chat' && status?.source === 'agent') {
    findModels = button('setup-btn', 'Find models', async () => {
      const raw: Record<string, string> = {};
      inputs.forEach((i, k) => { raw[k] = i.value; });
      const { values } = collectValues(option, raw);
      findModels!.disabled = true;
      setStatus(out, 'busy', 'Asking the server…');
      try {
        const r = await post('/probe', { option_id: option.id, values });
        datalist.innerHTML = '';
        for (const m of (r.models || []) as string[]) { const o = el('option'); o.value = m; datalist.appendChild(o); }
        const model = inputs.get('model') as HTMLInputElement | undefined;
        if (r.models?.length && model && !model.value) model.value = r.models[0];
        if (r.models?.length) setStatus(out, 'ok', `${r.models.length} model${r.models.length === 1 ? '' : 's'} found.`);
        else setStatus(out, 'error', r.detail || 'The server did not list any models.');
      } catch (e: any) { setStatus(out, 'error', e?.message || 'Could not ask the server.'); }
      findModels!.disabled = false;
    });
    findModels.dataset.role = 'find-models';
  }

  let busy = false;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (busy) return;
    const raw: Record<string, string> = {};
    inputs.forEach((i, k) => { raw[k] = i.value; });
    const { values, missing } = collectValues(option, raw, requiredFields(option, preset));
    if (missing) {
      setStatus(out, 'error', `${missing.label} is required.`);
      inputs.get(missing.name)?.focus();
      return;
    }
    await attempt(values);
  });

  const attempt = async (values: Record<string, string>, decision?: string): Promise<void> => {
    busy = true;
    submit.disabled = true;
    form.querySelector('[data-role="memory-confirm"]')?.remove();
    setStatus(out, 'busy', slot.id === 'memory' ? 'Checking…' : 'Connecting…');
    let flow: SetupFlow;
    try {
      flow = await slot.connect(option, values, modelSelect?.value || '', group, decision);
      if (flow.message && !flowSettled(flow)) setStatus(out, 'busy', flow.message);
      if (flow.flow_id && !flowSettled(flow)) {
        flow = await pollFlow(flow, (f) => { if (!flowSettled(f)) setStatus(out, 'busy', f.message || 'Connecting…'); });
      }
    } catch (e: any) {
      flow = { flow_id: null, status: 'error', error: e?.message || 'Could not connect.' };
    }
    busy = false;
    submit.disabled = false;
    if (!overlay || overlay.hidden || !form.isConnected) return;
    if (flow.confirm) {
      // The server needs a decision first (memory: re-index the bank, or keep its vectors).
      setStatus(out, 'idle', '');
      submit.disabled = true;
      out.after(confirmBox(flow.confirm, (d) => { void attempt(values, d); }, () => {
        form.querySelector('[data-role="memory-confirm"]')?.remove();
        submit.disabled = false;
      }));
      return;
    }
    if (flow.status === 'done') { await connected(slot, flow.message || 'Connected.'); return; }
    if (flow.status === 'cancelled') { setStatus(out, 'idle', ''); return; }
    // The provider's own words, verbatim; the form stays for another try.
    setStatus(out, 'error', flow.error || 'Could not connect.');
  };

  // Test connection (the live voice slot): the AUDIO BRIDGE tries the
  // server — it is what has to reach it in a call — and says where things
  // stand. Nothing is saved.
  let testBtn: HTMLButtonElement | null = null;
  const testOut = el('div', 'setup-live-test');
  testOut.hidden = true;
  testOut.setAttribute('aria-live', 'polite');
  const clearTest = (): void => { testOut.hidden = true; testOut.innerHTML = ''; delete testOut.dataset.state; };
  if (option.testable) {
    form.insertBefore(testOut, out);
    testBtn = button('setup-btn', 'Test connection', async () => {
      const raw: Record<string, string> = {};
      inputs.forEach((i, k) => { raw[k] = i.value; });
      const { values } = collectValues(option, raw);
      testBtn!.disabled = true;
      clearTest();
      setStatus(out, 'busy', 'The audio service is trying the server…');
      try {
        const r = await post('/speech/test', { slot: group?.id || 'live', option_id: option.id, values });
        setStatus(out, 'idle', '');
        showTest(testOut, r as LiveTestResult);
      } catch (e: any) {
        setStatus(out, 'error', e?.message || 'Could not run the test.');
      }
      testBtn!.disabled = false;
    });
    testBtn.dataset.role = 'test-connection';
  }

  const back = canGoBack ? null : skipButton(slot);
  form.appendChild(footer(back, findModels, testBtn, submit));
  c.appendChild(form);
  (inputs.values().next().value as HTMLInputElement | undefined)?.focus({ preventScroll: true });
}

/** The compact Test connection result (setupModel.ts liveTestView). */
function showTest(box: HTMLElement, r: LiveTestResult): void {
  const v = liveTestView(r);
  box.innerHTML = '';
  box.hidden = false;
  box.dataset.state = r.state;
  box.dataset.tone = v.tone;
  if (v.tone === 'error') box.setAttribute('role', 'alert'); else box.removeAttribute('role');
  const head = el('div', 'setup-live-test-head');
  head.appendChild(el('span', 'setup-live-test-dot'));
  head.appendChild(el('span', 'setup-live-test-headline', v.headline));
  if (r.server) head.appendChild(el('span', 'setup-live-test-server', r.server.replace(/^wss?:\/\//, '')));
  box.appendChild(head);
  const list = el('ul', 'setup-live-test-lines');
  for (const line of v.lines) {
    const li = el('li', 'setup-live-test-line');
    li.dataset.ok = line.ok === true ? 'yes' : line.ok === false ? 'no' : 'info';
    li.appendChild(el('span', 'setup-live-test-mark', line.ok === true ? '✓' : line.ok === false ? '✕' : '·'));
    li.appendChild(el('span', '', line.text));
    list.appendChild(li);
  }
  box.appendChild(list);
}

function setStatus(out: HTMLElement, tone: 'idle' | 'busy' | 'ok' | 'error', text: string): void {
  out.innerHTML = '';
  out.dataset.tone = tone;
  if (!text) return;
  if (tone === 'busy') out.appendChild(el('span', 'setup-spinner'));
  if (tone === 'error') out.setAttribute('role', 'alert'); else out.removeAttribute('role');
  out.appendChild(el('span', 'setup-status-text', text));
}

async function connected(slot: SlotDef, message: string): Promise<void> {
  const fresh = await fetchStatus();
  if (fresh) status = fresh;
  if (slot.id === 'chat') {
    // Whatever the next probe says, this session connected a model: the gate is off.
    if (status) { status.needs_setup = false; status.needsSetup = false; }
  }
  window.dispatchEvent(new CustomEvent('parley:setup-changed'));
  gateNote = '';
  if (slot.stays) { banner = message; render(); return; }   // back to the list, now showing what is connected
  advance(message);
}

function renderDevice(c: HTMLElement, slot: SlotDef, option: SetupOption): void {
  c.innerHTML = '';
  c.dataset.view = 'device';
  c.appendChild(backButton(c, slot));
  c.appendChild(header(`Sign in with ${option.label}`, 'Approve the sign-in on this or any other device. This screen updates by itself.'));

  const body = el('div', 'setup-device');
  const one = el('div', 'setup-device-step');
  one.appendChild(el('span', 'setup-device-num', '1'));
  const oneBody = el('div', 'setup-device-body');
  oneBody.appendChild(el('span', 'setup-device-label', 'Open the sign-in page'));
  const openBtn = button('setup-btn setup-btn-primary', 'Open sign-in page', () => { if (url) void openLink(url); });
  openBtn.dataset.role = 'open-signin';
  openBtn.disabled = true;
  const urlText = el('span', 'setup-device-url');
  oneBody.append(openBtn, urlText);
  one.appendChild(oneBody);

  const two = el('div', 'setup-device-step');
  two.appendChild(el('span', 'setup-device-num', '2'));
  const twoBody = el('div', 'setup-device-body');
  twoBody.appendChild(el('span', 'setup-device-label', 'Enter this code'));
  const codeRow = el('div', 'setup-code-row');
  const code = el('output', 'setup-code', '');
  code.dataset.role = 'user-code';
  code.setAttribute('aria-label', 'Sign-in code');
  const copyBtn = button('setup-btn setup-code-copy', '', async () => {
    if (!code.textContent) return;
    try { await navigator.clipboard.writeText(code.textContent); copyLabel.textContent = 'Copied'; }
    catch { copyLabel.textContent = 'Copy failed'; }
    setTimeout(() => { copyLabel.textContent = 'Copy'; }, 1600);
  });
  const copyLabel = el('span', '', 'Copy');
  copyBtn.append(glyph('copy', 16), copyLabel);
  copyBtn.dataset.role = 'copy-code';
  copyBtn.disabled = true;
  codeRow.append(code, copyBtn);
  twoBody.appendChild(codeRow);
  two.appendChild(twoBody);
  body.append(one, two);
  c.appendChild(body);

  const out = el('div', 'setup-status');
  out.setAttribute('aria-live', 'polite');
  c.appendChild(out);
  const expiry = el('div', 'setup-hint setup-expiry');
  c.appendChild(expiry);
  const cancel = button('setup-btn setup-btn-quiet', 'Cancel', () => { stopLive(); c.innerHTML = ''; renderSlot(c, slot); });
  cancel.dataset.role = 'cancel-flow';
  c.appendChild(footer(cancel));

  let url = '';
  const paint = (f: SetupFlow) => {
    if (f.verification_url && f.verification_url !== url) {
      url = f.verification_url;
      openBtn.disabled = false;
      urlText.textContent = url.replace(/^https?:\/\//, '');
    }
    if (f.user_code && code.textContent !== f.user_code) { code.textContent = f.user_code; copyBtn.disabled = false; }
    if (f.expires_at && ticker === null) {
      const tick = () => { const left = countdown(f.expires_at, Date.now()); expiry.textContent = left ? `The code expires in ${left}.` : ''; };
      tick();
      ticker = window.setInterval(tick, 1000);
    }
    if (!flowSettled(f)) setStatus(out, 'busy', f.status === 'waiting' ? (f.message || 'Waiting for you to approve the sign-in…') : 'Getting a sign-in code…');
  };
  setStatus(out, 'busy', 'Getting a sign-in code…');

  void (async () => {
    let flow: SetupFlow;
    try {
      flow = await slot.connect(option, {}, '', null);
      if (!body.isConnected) {            // left the screen before the answer came
        if (flow.flow_id) void fetch(apiUrl(`/api/parley/setup/flows/${encodeURIComponent(flow.flow_id)}/cancel`), { method: 'POST' }).catch(() => {});
        return;
      }
      paint(flow);
      if (flow.flow_id && !flowSettled(flow)) flow = await pollFlow(flow, paint);
    } catch (e: any) {
      flow = { flow_id: null, status: 'error', error: e?.message || 'Could not start the sign-in.' };
    }
    if (!overlay || overlay.hidden || !body.isConnected) return;
    if (ticker !== null) { clearInterval(ticker); ticker = null; }
    if (flow.status === 'done') { await connected(slot, flow.message || 'Signed in.'); return; }
    if (flow.status === 'cancelled') return;
    expiry.textContent = '';
    openBtn.disabled = true;
    copyBtn.disabled = true;
    body.classList.add('is-over');
    setStatus(out, 'error', flow.error || 'The sign-in did not finish.');
    cancel.textContent = 'Choose another option';
    const retry = button('setup-btn setup-btn-primary', 'Try again', () => renderDevice(c, slot, option));
    retry.dataset.role = 'retry';
    cancel.parentElement?.appendChild(retry);
  })();
}

// ── memory: what is in use, what extracts facts, a change in progress ──

const nowS = (): number => Math.floor(Date.now() / 1000);

async function fetchMemory(): Promise<MemoryStatus | null> {
  try {
    const r = await fetch(apiUrl('/api/parley/memory/embeddings'));
    if (!r.ok) return null;
    const doc = await r.json();
    return doc && typeof doc === 'object' && Array.isArray(doc.options) ? doc : null;
  } catch { return null; }
}

/** A decision the server asks for before it goes on, rendered in place (not a
 *  modal: the wizard is one already). One button per action the server names. */
function confirmBox(confirm: MemoryConfirm, onPick: (decision: string) => void, onCancel: () => void): HTMLElement {
  const box = el('div', 'setup-confirm');
  box.dataset.role = 'memory-confirm';
  box.dataset.kind = confirm.kind;
  box.setAttribute('role', 'alert');
  box.appendChild(el('p', 'setup-confirm-text', confirm.message));
  const row = el('div', 'setup-confirm-actions');
  const cancel = button('setup-btn setup-btn-quiet', 'Cancel', onCancel);
  cancel.dataset.role = 'confirm-cancel';
  row.appendChild(cancel);
  for (const a of confirm.actions || []) {
    const b = button(`setup-btn${a.primary ? ' setup-btn-primary' : ''}`, a.label, () => {
      row.querySelectorAll('button').forEach((x) => { (x as HTMLButtonElement).disabled = true; });
      onPick(a.id);
    });
    b.dataset.decision = a.id;
    row.appendChild(b);
  }
  box.appendChild(row);
  return box;
}

/** The lines above the Memory step's options: the model in use and the bank,
 *  which model extracts facts (the chat model — read-only here), and a change
 *  in progress with its progress bar. */
function memoryHead(): HTMLElement {
  const mem = status?.memory;
  const wrap = el('div', 'setup-memory-head');
  const now = el('div', 'setup-current');
  now.dataset.role = 'memory-now';
  now.appendChild(el('span', 'setup-current-label', 'Embeds'));
  const n = mem?.bank?.memories;
  const bank = typeof n === 'number' ? ` · ${n.toLocaleString('en-US')} ${n === 1 ? 'memory' : 'memories'}` : '';
  now.appendChild(el('span', 'setup-current-value', (memorySpecLine(mem?.active) || 'On this computer (CPU)') + bank));
  wrap.appendChild(now);

  const ex = el('div', 'setup-current');
  ex.dataset.role = 'memory-extraction';
  ex.appendChild(el('span', 'setup-current-label', 'Extracts facts'));
  const right = el('span', 'setup-current-stack');
  const chat = slotSummary(status?.chat);
  right.appendChild(el('span', 'setup-current-value', chat ? `Your chat model: ${chat}` : 'Your chat model (none connected yet)'));
  right.appendChild(el('span', 'setup-hint', 'It follows the model step: change the model there, and memory follows.'));
  ex.appendChild(right);
  wrap.appendChild(ex);

  if (mem?.managed_by_env) wrap.appendChild(noteBox('This box sets its embedding model in box.env, so it cannot be chosen here.', 'info'));
  if (mem?.warning) wrap.appendChild(noteBox(mem.warning, 'error'));
  if (mem?.bank?.mismatch && !memoryJobActive(mem.job)) {
    const w = noteBox(`Your memories were made by a different model (${mem.bank.dims}-dimension vectors), so recall cannot use them with ${mem.active?.label || 'this one'}. Choose the model that made them, or one to re-index them with.`, 'error');
    w.dataset.role = 'memory-mismatch';
    wrap.appendChild(w);
  }
  wrap.appendChild(memoryJobBox(mem));
  return wrap;
}

function memoryJobBox(mem: MemoryStatus | null | undefined): HTMLElement {
  const box = el('div', 'setup-memory-job');
  box.dataset.role = 'memory-job';
  const line = memoryJobLine(mem?.job, nowS());
  box.hidden = !line;
  box.dataset.phase = mem?.job?.phase || '';
  if (!line) return box;
  box.appendChild(el('span', 'setup-memory-job-text', line));
  const frac = memoryJobFraction(mem?.job);
  if (frac !== null) {
    const bar = el('progress', 'setup-memory-bar') as HTMLProgressElement;
    bar.max = 1;
    bar.value = frac;
    box.appendChild(bar);
  }
  if (mem?.job?.phase === 'failed') box.classList.add('is-error');
  return box;
}

/** While a change runs: refresh its line in place every 2 s; when its phase
 *  changes (it finished, or the cards' states move) re-render the step. */
function watchMemoryJob(c: HTMLElement): void {
  if (!memoryJobActive(status?.memory?.job)) return;
  const tick = async (): Promise<void> => {
    memoryTimer = null;
    const mem = await fetchMemory();
    if (!overlay || overlay.hidden || step !== 'memory' || !c.isConnected || c.dataset.view !== 'options') return;
    if (mem && status) {
      const before = status.memory?.job?.phase;
      status.memory = mem;
      if (mem.job?.phase !== before || !memoryJobActive(mem.job)) { render(); return; }
      c.querySelector('[data-role="memory-job"]')?.replaceWith(memoryJobBox(mem));
    }
    memoryTimer = window.setTimeout(() => { void tick(); }, 2000);
  };
  memoryTimer = window.setTimeout(() => { void tick(); }, 2000);
}

// ── notifications ────────────────────────────────────────────────────

async function currentNotificationState(): Promise<NotificationState> {
  const nav: any = navigator;
  let subscribed = false;
  try { subscribed = !!(await getActiveSubscription()); } catch { /* treated as off */ }
  let standalone = false;
  try { standalone = nav.standalone === true || window.matchMedia('(display-mode: standalone)').matches; } catch { /* not standalone */ }
  return notificationState({
    nativePush: hasNativePush(),
    ios: isIos(nav.userAgent || '', nav.platform || '', nav.maxTouchPoints || 0),
    standalone, supported: isPushSupported(), permission: getPermission(), subscribed,
  });
}

async function renderNotifications(c: HTMLElement): Promise<void> {
  const state = await currentNotificationState();
  if (step !== 'notifications' || !overlay || overlay.hidden) return;
  notificationsOn = state === 'on';
  if (state === 'on') { advance(banner); return; }
  c.dataset.view = `notifications-${state}`;
  c.appendChild(header('Notifications', state === 'ask'
    ? 'Get a notification when a reply arrives while Parley is closed or in the background.'
    : ''));
  if (banner) c.appendChild(noteBox(banner, 'ok'));
  const out = el('div', 'setup-status');
  out.setAttribute('aria-live', 'polite');

  if (state === 'ask') {
    const on = button('setup-btn setup-btn-primary', 'Turn on notifications', async () => {
      on.disabled = true;
      setStatus(out, 'busy', 'Waiting for permission…');
      try {
        await pushSubscribe();
        notificationsOn = true;
        advance('Notifications are on.');
      } catch (e: any) {
        on.disabled = false;
        setStatus(out, 'error', e?.message || 'Could not turn notifications on.');
      }
    });
    on.dataset.role = 'notifications-on';
    c.appendChild(out);
    c.appendChild(footer(button('setup-btn setup-btn-quiet', 'Not now', () => advance()), on));
    return;
  }
  const explain = el('div', 'setup-explain');
  if (state === 'ios-install') {
    explain.appendChild(el('p', '', 'On iPhone and iPad, notifications only work once Parley is on your Home Screen.'));
    const list = el('ol', 'setup-steps');
    const first = el('li');
    first.append(document.createTextNode('Tap Share '), glyph('share', 16), document.createTextNode(' in Safari.'));
    list.append(first, el('li', '', 'Choose Add to Home Screen.'), el('li', '', 'Open Parley from the Home Screen, then turn notifications on in Settings.'));
    explain.appendChild(list);
  } else if (state === 'blocked') {
    explain.appendChild(el('p', '', 'Notifications are blocked for this site. Allow them in your browser or device settings, then turn them on in Parley’s Settings.'));
  } else {
    explain.appendChild(el('p', '', 'This browser cannot show notifications. Parley works without them; replies appear when you open it.'));
  }
  c.appendChild(explain);
  const cont = button('setup-btn setup-btn-primary', 'Continue', () => advance());
  cont.dataset.role = 'continue';
  c.appendChild(footer(cont));
}

// ── backups: the recovery key, once ──────────────────────────────────

async function renderRecoveryKey(c: HTMLElement): Promise<void> {
  c.dataset.view = 'recovery-key';
  c.appendChild(header('Your recovery key',
    (backupInfo && !backupInfo.enabled
      ? 'Automatic backups are OFF on this box (PARLEY_BOX_BACKUPS=off), so nothing is backed up until they are turned on. '
        + 'Any backup this box makes is encrypted with this key; without it, a backup cannot be restored. '
      : 'This box backs up everything every night, encrypted with this key. Without it, a backup cannot be restored. ')
    + 'This is the only time it is shown without asking; later it is in Settings › Storage.'));
  if (banner) c.appendChild(noteBox(banner, 'ok'));
  const slot = el('div', 'setup-status');
  slot.setAttribute('aria-live', 'polite');
  c.appendChild(slot);
  const later = button('setup-btn setup-btn-quiet', 'Later', () => advance());
  later.dataset.role = 'key-later';
  c.appendChild(footer(later));
  let key = '';
  try { key = await backups.revealKey(); } catch (e: any) {
    setStatus(slot, 'error', `Could not load the recovery key: ${e?.message ?? e}. It is in Settings › Storage.`);
    return;
  }
  if (step !== 'backup' || !overlay || overlay.hidden) return;
  slot.replaceWith(backups.keyPanel(key, {
    acknowledged: false,
    confirmLabel: 'Continue',
    onSaved: () => backups.markKeySaved().then(() => {
      if (backupInfo) backupInfo.keySaved = true;
      advance('Recovery key saved.');
    }, (e) => {
      c.insertBefore(noteBox(`Could not record that: ${e?.message ?? e}`, 'error'), c.lastElementChild);
      throw e;
    }),
  }));
}

// ── done ─────────────────────────────────────────────────────────────

function renderDone(c: HTMLElement): void {
  c.dataset.view = 'done';
  const manage = mode === 'manage';
  c.appendChild(header(manage ? 'Model connection updated' : 'You are all set', manage ? '' : 'Type or talk in the box at the bottom to start.'));
  const list = el('dl', 'setup-summary');
  const line = (name: string, value: string, on: boolean) => {
    const row = el('div', 'setup-summary-row');
    row.dataset.on = on ? '1' : '0';
    row.append(el('dt', '', name), el('dd', '', value));
    list.appendChild(row);
  };
  const chat = slotSummary(status?.chat);
  line('Model', chat || (banner || 'Connected'), true);
  if (!manage) {
    const voice = speechSummary(status?.speech);
    line('Voice', voice || 'Not set up', !!voice);
    if (memoryGroups(status?.memory).length) line('Memory', memorySpecLine(status?.memory?.active) || 'On this computer', true);
    line('Notifications', notificationsOn ? 'On' : 'Off', notificationsOn);
    if (backupInfo) {
      const when = backupScheduleText(backupInfo.enabled, backupInfo.time);
      line('Backups', backupInfo.keySaved ? `${when} · recovery key saved` : `${when} · save your recovery key in Settings › Storage`,
        backupInfo.enabled && backupInfo.keySaved);
    }
  }
  c.appendChild(list);
  if (status?.speech?.restart_required && !manage) {
    c.appendChild(noteBox(RESTART_NOTE, 'info'));
  }
  if (!manage) c.appendChild(el('p', 'setup-hint', 'Everything here can be changed later in Settings.'));
  const go = button('setup-btn setup-btn-primary', manage ? 'Done' : 'Start chatting', finish);
  go.dataset.role = 'finish';
  c.appendChild(footer(go));
  go.focus({ preventScroll: true });
}

// ── Settings › Agent: "Model connection" and "Voice services" ────────

function settingsRow(key: SlotId, label: string, summary: string, state: 'ready' | 'missing' | 'error', action: string): HTMLElement {
  const row = el('div', 'row');
  row.dataset.setupRow = key;
  row.dataset.status = state;
  const text = el('div', 'row-text');
  text.appendChild(el('label', '', label));
  const hint = el('span', 'hint', summary);
  hint.dataset.role = 'setup-summary';
  text.appendChild(hint);
  const control = el('div', 'row-control');
  const change = button('settings-btn', action, () => { void openFromSettings(key); });
  change.dataset.role = 'setup-change';
  control.appendChild(change);
  row.append(text, control);
  return row;
}

/** Two rows at the top of the Agent section: what is connected, and Change.
 *  "Model connection" is absent when the backend has no setup surface;
 *  "Voice services" is Parley's own and shows whenever the server declares
 *  speech slots. Idempotent. */
export async function mountSettingsRow(host: HTMLElement): Promise<void> {
  const fresh = await fetchStatus();
  if (fresh) status = fresh;
  host.querySelectorAll('[data-setup-row]').forEach((r) => r.remove());
  if (!status) return;
  const rows: HTMLElement[] = [];
  const chat = status.chat;
  if (chat && (status.options || []).length) {
    rows.push(settingsRow('chat', 'Model connection',
      chat.status === 'error' ? `${slotSummary(chat)}: ${chat.detail || 'not working'}` : (slotSummary(chat) || 'Nothing connected'),
      chat.status, chat.status === 'ready' ? 'Change' : 'Connect'));
  }
  if (speechGroups(status.speech).length) {
    const voice = speechSummary(status.speech);
    rows.push(settingsRow('speech', 'Voice services', voice || 'Not set up', voice ? 'ready' : 'missing', voice ? 'Change' : 'Set up'));
  }
  if (memoryGroups(status.memory).length) rows.push(memorySettingsRow(status.memory!));
  const after = host.querySelector('.group-label');
  let anchor: ChildNode | null = after ? after.nextSibling : host.firstChild;
  for (const row of rows) { host.insertBefore(row, anchor); anchor = row.nextSibling; }
}

let memoryRowTimer: number | null = null;

/** Settings › Agent › Memory: the model in use, the bank's size, a change in
 *  progress (with its bar), and ONE control — Change, or Cancel while a change
 *  can still be cancelled. Refreshes itself while a change runs. */
function memorySettingsRow(mem: MemoryStatus): HTMLElement {
  const running = memoryJobActive(mem.job);
  const failed = mem.job?.phase === 'failed' && !!memoryJobLine(mem.job, nowS());
  const bad = !!mem.warning || (!!mem.bank?.mismatch && !running);
  const cancellable = running && mem.job?.phase !== 'swapping';
  const row = settingsRow('memory', 'Memory', memorySummary(mem, nowS()) || 'On this computer', bad || failed ? 'error' : 'ready', 'Change');
  row.dataset.phase = mem.job?.phase || '';
  const text = row.querySelector('.row-text')!;
  if (mem.warning) text.appendChild(el('span', 'hint memory-row-warning', mem.warning));
  const frac = memoryJobFraction(mem.job);
  if (running && frac !== null) {
    const bar = el('progress', 'memory-row-bar') as HTMLProgressElement;
    bar.max = 1; bar.value = frac;
    bar.dataset.role = 'memory-progress';
    text.appendChild(bar);
  }
  const btn = row.querySelector('[data-role="setup-change"]') as HTMLButtonElement;
  if (running) {
    btn.textContent = cancellable ? 'Cancel' : 'Switching…';
    btn.disabled = !cancellable;
    btn.dataset.role = 'memory-cancel';
    const fresh = btn.cloneNode(true) as HTMLButtonElement;   // drop the Change handler
    fresh.addEventListener('click', async () => {
      fresh.disabled = true;
      try { await fetch(apiUrl('/api/parley/memory/embeddings/cancel'), { method: 'POST' }); } catch { /* the next refresh says */ }
      refreshMemoryRow(row);
    });
    btn.replaceWith(fresh);
  }
  if (running) scheduleMemoryRow(row);
  return row;
}

function scheduleMemoryRow(row: HTMLElement): void {
  if (memoryRowTimer !== null) clearTimeout(memoryRowTimer);
  memoryRowTimer = window.setTimeout(() => { memoryRowTimer = null; refreshMemoryRow(row); }, 3000);
}

function refreshMemoryRow(row: HTMLElement): void {
  void fetchMemory().then((mem) => {
    if (!row.isConnected || !mem) return;
    if (status) status.memory = mem;
    row.replaceWith(memorySettingsRow(mem));
  });
}

let settingsHooked = false;
/** Re-render Settings' agent rows (this row and the model picker) after a change. */
export function watchSettingsRow(reload: () => void): void {
  if (settingsHooked) return;
  settingsHooked = true;
  window.addEventListener('parley:setup-changed', reload);
}
