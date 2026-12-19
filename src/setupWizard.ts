/**
 * Setup wizard — "connect a model", then voice, then notifications.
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
import { icon } from './ui/icons.ts';
import { isNativeShell, openExternal } from './native/externalLinks.ts';
import { hasNativePush } from './notifications/nativeModel.ts';
import { getPermission } from './notifications/permission.ts';
import { getActiveSubscription, isPushSupported, subscribe as pushSubscribe } from './notifications/subscription.ts';
import {
  collectValues, countdown, flowSettled, groupOptions, isIos, notificationState, slotSummary, statusNeedsSetup,
} from './setupModel.ts';
import type { NotificationState, SetupFlow, SetupOption, SetupStatus, SlotState } from './setupModel.ts';

const POLL_MS = 1500;
const MAX_WAIT_MS = 20 * 60_000;

// ── slots ────────────────────────────────────────────────────────────

interface SlotDef {
  id: 'chat' | 'speech';
  title: string;
  lead: string;
  optional: boolean;
  primary: string;
  state: (s: SetupStatus) => SlotState | null | undefined;
  options: (s: SetupStatus) => SetupOption[];
  /** Start connecting; resolves with a Flow (possibly already settled). */
  connect: (option: SetupOption, values: Record<string, string>, model: string) => Promise<SetupFlow>;
}

const SLOTS: SlotDef[] = [
  {
    id: 'chat', title: 'Connect a model', optional: false, primary: 'Connect',
    lead: 'Parley needs a model to talk to. Pick how you want to connect one.',
    state: (s) => s.chat,
    options: (s) => s.options || [],
    connect: (option, values, model) => post('/connect', { option_id: option.id, values, ...(model ? { model } : {}) }),
  },
  {
    id: 'speech', title: 'Voice', optional: true, primary: 'Save key',
    lead: 'Optional. A speech key turns on dictation, calls, meeting transcripts and spoken replies. You can add it later in Settings.',
    state: (s) => s.speech,
    options: (s) => s.speech?.options || [],
    connect: async (option, values) => {
      const r = await post('/speech', { option_id: option.id, values });
      const message = r.restart_required
        ? 'Spoken replies work now. Dictation and calls start working once the audio service restarts.'
        : (r.warning || 'Voice is ready.');
      return { flow_id: null, status: 'done', message };
    },
  },
];

type StepId = 'chat' | 'speech' | 'notifications' | 'done';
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
let notificationsOn = false;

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
  status = await fetchStatus();
  if (statusNeedsSetup(status) && (status?.options || []).length > 0) {
    diag('[setup] no working chat model — offering the setup wizard');
    show('first-run');
  }
}

/** Settings › Agent › Model connection › Change. */
export async function openFromSettings(): Promise<void> {
  const fresh = await fetchStatus(true);
  if (fresh) status = fresh;
  if (!status || !(status.options || []).length) return;
  gateNote = '';
  show('manage');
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
}

// ── shell ────────────────────────────────────────────────────────────

function show(m: Mode): void {
  mode = m;
  banner = '';
  if (m === 'manage') { steps = ['chat', 'done']; step = 'chat'; }
  else {
    steps = ['chat', 'speech', 'notifications', 'done'];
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
  if (step === 'done') { renderDone(c); return; }
  const slot = SLOTS.find((s) => s.id === step)!;
  // A slot that is already fine is not asked about again on first run.
  if (mode === 'first-run' && slot.optional && slot.state(status)?.status === 'ready') { advance(banner); return; }
  renderSlot(c, slot);
}

// ── a slot: options → form / sign-in code ────────────────────────────

function renderSlot(c: HTMLElement, slot: SlotDef): void {
  const options = slot.options(status!);
  if (options.length === 1 && options[0].kind !== 'device-code') { renderForm(c, slot, options[0], false); return; }
  c.dataset.view = 'options';
  const state = slot.state(status!);
  const lead = mode === 'manage' ? 'Change how Parley reaches its model, or repair a connection that stopped working.' : slot.lead;
  c.appendChild(header(mode === 'manage' ? 'Model connection' : slot.title, lead));
  if (gateNote) c.appendChild(noteBox(gateNote, 'info'));
  if (banner) c.appendChild(noteBox(banner, 'ok'));
  if (mode === 'manage' && state) {
    const cur = el('div', 'setup-current');
    cur.dataset.status = state.status;
    cur.appendChild(el('span', 'setup-current-label', 'Now'));
    cur.appendChild(el('span', 'setup-current-value', slotSummary(state) || 'Nothing connected'));
    c.appendChild(cur);
    if (state.status === 'error' && state.detail) c.appendChild(noteBox(state.detail, 'error'));
  }
  const list = el('div', 'setup-groups');
  for (const group of groupOptions(options)) {
    const sec = el('section', 'setup-group');
    sec.appendChild(el('h3', 'setup-group-title', group.title));
    const rows = el('div', 'setup-options');
    for (const o of group.options) {
      const row = button('setup-option', '', () => {
        gateNote = ''; banner = '';
        if (o.kind === 'device-code') renderDevice(c, slot, o);
        else renderForm(c, slot, o, true);
      });
      row.dataset.option = o.id;
      const text = el('span', 'setup-option-text');
      text.appendChild(el('span', 'setup-option-label', o.label));
      if (o.description) text.appendChild(el('span', 'setup-option-desc', o.description));
      row.append(text, glyph('chevronRight', 18));
      rows.appendChild(row);
    }
    sec.appendChild(rows);
    list.appendChild(sec);
  }
  c.appendChild(list);
  c.appendChild(footer(skipButton(slot)));
}

function skipButton(slot: SlotDef): HTMLElement {
  if (mode === 'manage') return button('setup-btn setup-btn-quiet', 'Close', hide);
  if (slot.optional) return button('setup-btn setup-btn-quiet', 'Skip', () => advance());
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

function renderForm(c: HTMLElement, slot: SlotDef, option: SetupOption, canGoBack: boolean): void {
  c.innerHTML = '';
  c.dataset.view = 'form';
  if (canGoBack) c.appendChild(backButton(c, slot));
  c.appendChild(header(canGoBack ? option.label : slot.title, canGoBack ? (option.description || '') : slot.lead));
  if (banner) c.appendChild(noteBox(banner, 'ok'));

  const form = el('form', 'setup-form');
  form.noValidate = true;
  const inputs = new Map<string, HTMLInputElement | HTMLSelectElement>();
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
    form.appendChild(wrap);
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
    const { values, missing } = collectValues(option, raw);
    if (missing) {
      setStatus(out, 'error', `${missing.label} is required.`);
      inputs.get(missing.name)?.focus();
      return;
    }
    busy = true;
    submit.disabled = true;
    setStatus(out, 'busy', 'Connecting…');
    let flow: SetupFlow;
    try {
      flow = await slot.connect(option, values, modelSelect?.value || '');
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
    if (flow.status === 'done') { await connected(slot, flow.message || 'Connected.'); return; }
    if (flow.status === 'cancelled') { setStatus(out, 'idle', ''); return; }
    // The provider's own words, verbatim; the form stays for another try.
    setStatus(out, 'error', flow.error || 'Could not connect.');
  });

  const back = canGoBack ? null : skipButton(slot);
  form.appendChild(footer(back, findModels, submit));
  c.appendChild(form);
  (inputs.values().next().value as HTMLInputElement | undefined)?.focus({ preventScroll: true });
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
    window.dispatchEvent(new CustomEvent('parley:setup-changed'));
  }
  gateNote = '';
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
      flow = await slot.connect(option, {}, '');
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
    const speechOn = status?.speech?.status === 'ready';
    line('Voice', speechOn ? (status?.speech?.provider_label || 'On') : 'Not set up', speechOn);
    line('Notifications', notificationsOn ? 'On' : 'Off', notificationsOn);
  }
  c.appendChild(list);
  if (status?.speech?.restart_required && !manage) {
    c.appendChild(noteBox('Dictation and calls start working once the audio service restarts.', 'info'));
  }
  if (!manage) c.appendChild(el('p', 'setup-hint', 'Everything here can be changed later in Settings.'));
  const go = button('setup-btn setup-btn-primary', manage ? 'Done' : 'Start chatting', finish);
  go.dataset.role = 'finish';
  c.appendChild(footer(go));
  go.focus({ preventScroll: true });
}

// ── Settings › Agent › Model connection ──────────────────────────────

/** One row at the top of the Agent section: what is connected, and Change.
 *  Absent when the backend has no setup surface. Idempotent. */
export async function mountSettingsRow(host: HTMLElement): Promise<void> {
  const fresh = await fetchStatus();
  if (fresh) status = fresh;
  host.querySelector('[data-setup-row]')?.remove();
  if (!status || !(status.options || []).length || !status.chat) return;
  const row = el('div', 'row');
  row.setAttribute('data-setup-row', '');
  row.dataset.status = status.chat.status;
  const text = el('div', 'row-text');
  text.appendChild(el('label', '', 'Model connection'));
  const hint = el('span', 'hint', status.chat.status === 'error'
    ? `${slotSummary(status.chat)}: ${status.chat.detail || 'not working'}`
    : (slotSummary(status.chat) || 'Nothing connected'));
  hint.dataset.role = 'setup-summary';
  text.appendChild(hint);
  const control = el('div', 'row-control');
  const change = button('settings-btn', status.chat.status === 'ready' ? 'Change' : 'Connect', () => { void openFromSettings(); });
  change.dataset.role = 'setup-change';
  control.appendChild(change);
  row.append(text, control);
  const label = host.querySelector('.group-label');
  if (label && label.nextSibling) host.insertBefore(row, label.nextSibling);
  else host.appendChild(row);
}

let settingsHooked = false;
/** Re-render Settings' agent rows (this row and the model picker) after a change. */
export function watchSettingsRow(reload: () => void): void {
  if (settingsHooked) return;
  settingsHooked = true;
  window.addEventListener('parley:setup-changed', reload);
}
