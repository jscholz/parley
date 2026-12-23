// Recording pill + capture entry points (plan §3.4).
//
// The pill is app-global chrome (markup lives outside chat-scoped
// containers in index.html) — it must survive session switches while a
// meeting records. Deliberately loud (red, pulsing dot): the pill IS
// the on-device consent surface (plan finding #9).
//
// Entry points wired here:
//   * mic chevron menu "🎙 Record meeting" (instant start — no prompt)
//   * /?capture=start URL param (manifest shortcut → pocket start;
//     whether iOS grants mic without an in-page tap is the Phase-0(e)
//     open question — failure lands on a toast, never a broken state)
//   * capture_control envelopes (POST /api/parley/captures/control →
//     external triggers: Shortcuts, hardware buttons)

import {
  startMeetingCapture, stopMeetingCapture, markMoment,
  pauseMeetingCapture, resumeMeetingCapture,
  getCaptureState, resumePendingUploads, type CaptureUiState,
} from './recorder.ts';
import { openPillSheet } from './pillSheet.ts';
import { getSyncState, type CaptureSyncState } from './syncStatus.ts';
import { chunkProgress } from './chunkProgress.ts';
import { toast as showToast } from '../toast.ts';
import { setMeetingChecks, meetingBlocks } from '../audio/shared/capture.ts';
import { initMeetingLive, MEETING_STATUS } from './meetingLive.ts';
import * as switchCtl from '../switchController.ts';
import { log } from '../util/log.ts';

let timerInterval: number | null = null;

/** What the pill shows when NO recording is live (sync transparency,
 *  2026-10-23): buffered audio waiting for the network, a backlog
 *  draining, the server transcribing, or a transcript that just
 *  landed. null = nothing to say, pill hidden. */
type SyncMode = 'syncing' | 'processing' | 'ready' | null;

function syncMode(sync: CaptureSyncState): SyncMode {
  if (sync.blocked || sync.pending > 0) return 'syncing';
  if (sync.processing) return 'processing';
  if (sync.ready) return 'ready';
  return null;
}

/** "Uploading 57 of 132" — the human count is the one being sent now. */
function uploadingWord(sync: CaptureSyncState): string {
  const total = Math.max(sync.batch, sync.pending);
  const current = Math.min(total, total - sync.pending + 1);
  return total > 1 ? `Uploading ${current} of ${total}` : 'Uploading…';
}

/** RECORDED time, not wall time: pause/interruption spans are
 *  subtracted, so the timer freezes while paused (field nit
 *  2026-07-09). Segment t0s and marks stay wall-relative — transcript
 *  offsets reflect real gaps; this is display-only. */
function fmtElapsed(st: CaptureUiState): string {
  const end = st.stalledSince ?? Date.now();
  const ms = Math.max(0, end - st.startedAt - st.stalledTotalMs);
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  return h > 0
    ? `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
    : `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** The chunk pie + ring: the wedge fills over the
 *  running chunk, the ring is the previous chunk's fate. Runs from
 *  render() and from the 1 s timer tick. */
function renderChunk(state: CaptureUiState): void {
  const pill = document.getElementById('capture-pill');
  const svg = document.getElementById('capture-pill-pie');
  if (!pill || !svg) return;
  const p = chunkProgress(state);
  pill.classList.toggle('chunking', state.active && state.phase === 'recording');
  svg.setAttribute('data-chunk', p.previous);
  // Inline style, not the presentation attribute: the stylesheet's
  // default dash array outranks an attribute and the wedge never drew.
  const fill = svg.querySelector('.pie-fill') as SVGElement | null;
  if (fill) fill.style.strokeDasharray = `${Math.round(p.fraction * 100)} 100`;
  const t = svg.querySelector('title');
  if (t) t.textContent = p.label;
  svg.setAttribute('aria-label', p.label);
}

function render(state: CaptureUiState, sync: CaptureSyncState = getSyncState()): void {
  const pill = document.getElementById('capture-pill');
  if (!pill) return;
  renderChunk(state);
  const title = document.getElementById('capture-pill-title');
  const timer = document.getElementById('capture-pill-timer');
  // 'starting' shows the pill in its honest gray "Starting microphone…"
  // form (postmortem 2026-08-18 P1): visible progress, NO red recording
  // state — nothing may look like success until the recorder is proven.
  // 'failed' MUST show (2026-08-27). It is the one state the user has to
  // see: the recording is over and nothing was saved. Hiding the pill
  // here would reproduce the incident exactly — silence where a warning
  // belongs.
  const liveShow = state.active || state.phase === 'starting'
    || state.phase === 'finishing' || state.phase === 'failed';
  // No live recording: the pill still has to account for audio that
  // exists only on this device, a backlog being sent, and a transcript
  // being built (Regression: all three were invisible).
  const mode: SyncMode = liveShow ? null : syncMode(sync);
  const show = liveShow || mode !== null;
  pill.hidden = !show;
  pill.classList.toggle('syncing', mode === 'syncing');
  pill.classList.toggle('processing', mode === 'processing');
  pill.classList.toggle('ready', mode === 'ready');
  pill.classList.toggle('waiting', mode === 'syncing' && sync.online === false);
  if (mode) {
    for (const cls of ['starting', 'interrupted', 'paused', 'finishing', 'failed', 'offline']) pill.classList.remove(cls);
    if (timerInterval != null) { window.clearInterval(timerInterval); timerInterval = null; }
    const stateEl = document.getElementById('capture-pill-state');
    const word = mode === 'syncing'
      ? sync.blocked ? 'Sync paused — reload to retry' : (sync.online === false ? 'Saved on this device — waiting for network' : uploadingWord(sync))
      : mode === 'processing' ? 'Transcribing…'
        : 'Transcript ready';
    if (stateEl) { stateEl.textContent = word; stateEl.hidden = false; }
    if (title) {
      title.textContent = mode === 'syncing'
        ? sync.blocked || (sync.titles.length ? sync.titles.join(' · ') : `${sync.pending} segment${sync.pending === 1 ? '' : 's'} buffered`)
        : mode === 'processing' ? (sync.processing?.title || 'Meeting')
          : `${sync.ready?.title || 'Meeting'} — tap to open`;
    }
    if (timer) timer.textContent = '';
    pill.setAttribute('role', mode === 'ready' ? 'button' : 'status');
    pill.setAttribute('title', mode === 'ready' ? 'Open the transcript'
      : mode === 'syncing' && sync.online === false
        ? 'Audio is safe on this device and uploads by itself when the network returns'
        : '');
    return;
  }
  pill.removeAttribute('role');
  pill.removeAttribute('title');
  pill.classList.toggle('starting', state.phase === 'starting');
  pill.classList.toggle('interrupted', state.phase === 'interrupted');
  pill.classList.toggle('paused', state.phase === 'paused');
  pill.classList.toggle('finishing', state.phase === 'finishing');
  pill.classList.toggle('failed', state.phase === 'failed');
  pill.classList.toggle('offline', !!state.offline && state.phase !== 'failed');
  if (!show) {
    if (timerInterval != null) { window.clearInterval(timerInterval); timerInterval = null; }
    return;
  }
  // B2 pill-HUD legibility: the state rides a dedicated chip
  // (#capture-pill-state) instead of a title SUFFIX. The suffix version
  // ("Board sync w/ finance — paused") lived in the title's
  // ellipsis zone, so on a phone any real meeting title truncated the
  // state word away and the gray-vs-gray dot was all that distinguished
  // paused from uploading. The chip is flex:none (never truncates) and
  // the title stays the meeting's name in every live phase. 'recording'
  // gets no word — red pulsing dot + running timer are that state.
  const stateEl = document.getElementById('capture-pill-state');
  if (stateEl) {
    // Offline (2026-10-05): the recording is fine — audio buffers on the
    // device and syncs when the network returns — but the user in the
    // windowless room deserves to know the server has not seen it yet.
    const offline = state.offline && state.phase !== 'failed';
    // A backlog behind a LIVE recording (slow uplink) is worth a word
    // too: "3 to upload" says the meeting is safe here and still being
    // sent, which is the trust the regression asked for.
    const backlog = sync.pending >= 2 ? `${sync.pending} to upload` : '';
    const word = state.phase === 'paused' ? 'Paused'
      : state.phase === 'interrupted' ? 'Reconnecting…'
        : state.phase === 'finishing' ? (offline ? 'Offline — will sync' : uploadingWord(sync))
          : state.phase === 'failed' ? 'Not recorded'
            : (offline && state.phase === 'recording') ? 'Offline — saving locally'
              : (state.phase === 'recording' ? backlog : '');
    stateEl.textContent = word;
    stateEl.hidden = !word;
  }
  if (title) {
    title.textContent = state.phase === 'starting'
      ? 'Starting microphone…'   // no title exists yet; the text IS the state
      : state.phase === 'failed'
        // The REASON is the message — "Meeting 2026-08-27" tells a user
        // who just lost an hour nothing they need.
        ? (state.failedReason || 'No audio was saved.')
        : (state.title || 'Recording');
  }
  // Pause button doubles as resume; swap glyphs + label.
  const pauseBtn = document.getElementById('capture-pill-pause');
  if (pauseBtn) {
    const paused = state.phase === 'paused';
    pauseBtn.querySelector('[data-icon="pause"]')?.toggleAttribute('hidden', paused);
    pauseBtn.querySelector('[data-icon="resume"]')?.toggleAttribute('hidden', !paused);
    pauseBtn.setAttribute('title', paused ? 'Resume recording' : 'Pause recording');
    pauseBtn.setAttribute('aria-label', paused ? 'Resume recording' : 'Pause recording');
  }
  if (timer) timer.textContent = state.startedAt ? fmtElapsed(state) : '';
  if (timerInterval == null) {
    timerInterval = window.setInterval(() => {
      const s = getCaptureState();
      const t = document.getElementById('capture-pill-timer');
      if (t && s.startedAt) t.textContent = fmtElapsed(s);
      renderChunk(s);
    }, 1000);
  }
}

function toast(message: string): void {
  // Reuse the pin drawer's status line if present; else log only.
  try {
    window.dispatchEvent(new CustomEvent('parley:pin-error', { detail: { message } }));
  } catch { /* non-browser */ }
  log(`[capture] ${message}`);
}

/** Placement-scoped start (regression): app-level entry
 *  points (rail button, URL param, capture_control, shortcuts) omit
 *  linkedChat → new dedicated session; the composer mic-menu passes
 *  the viewed chat so the meeting lands where the user is standing —
 *  matching what each button's LOCATION already implies. */
interface PillOptions {
  openChat?: (chatId: string) => void;
  inCall?: () => boolean;
}
let callbacks: PillOptions = {};

async function startFromUi(linkedChat?: string, includeAgent = false, onAccepted?: () => void): Promise<void> {
  try {
    const refusal = meetingBlocks(true);
    if (refusal) return showToast(refusal, 'err');
    onAccepted?.();
    const st = await startMeetingCapture({ linkedChat, includeAgent });
    // App-level start mints a NEW session — switch the view to it
    // (regression: session selection failed during capture). The
    // composer-menu start is already IN its session, so no jump there.
    if (!linkedChat && st.chatId && callbacks.openChat) {
      try { callbacks.openChat(st.chatId); } catch { /* view stays put — recording unaffected */ }
    }
    // First-use consent hint (plan finding #9, Granola convention):
    // no auto-announcements — the visible pill is the on-device state,
    // and disclosure to participants is the human's obligation. Say it
    // once, ever.
    try {
      const KEY = 'parley.capture.consentHintShown';
      if (!localStorage.getItem(KEY)) {
        localStorage.setItem(KEY, '1');
        toast('Recording started. Heads up: letting participants know is on you.');
      }
    } catch { /* storage unavailable — skip the hint, never the capture */ }
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    toast(/already held/.test(msg)
      ? 'Mic is busy (call or dictation active) — end it first, then start the recording.'
      : `Could not start recording: ${msg}`);
  }
}

/** Start a meeting recording in the chat on screen (the + menu item and
 *  the empty-chat button). With no chat in view it degrades to the
 *  app-level start (a new meeting chat, which the view then opens). */
export function startMeetingHere(includeAgent = false, onAccepted?: () => void): void {
  void startFromUi(switchCtl.viewedId() || undefined, includeAgent, onAccepted);
}

let startWithPreferences = startMeetingHere;

/** Global hotkey entry point (meeting-polish #25, Cmd+Shift+M):
 *  TOGGLE semantics, mirroring the header button's start↔stop flip —
 *  one binding both starts and stops, so a user mid-meeting never
 *  needs a second affordance. Start is PLACEMENT-SCOPED to the
 *  CURRENT session (the hotkey fires where the user is standing —
 *  same reasoning as the composer mic-menu item); with no session in
 *  view it degrades to the app-level path (mints a dedicated meeting
 *  session and jumps to it via callbacks.openChat). */
export function hotkeyToggleMeetingCapture(): void {
  if (captureInProgress()) {
    void stopMeetingCapture();
  } else {
    startWithPreferences();
  }
}

/** What "a capture is already running" means to a TOGGLE. `active` alone
 *  is not it: the honest 'starting' phase (postmortem 2026-08-18 P1)
 *  holds active=false for as long as mic acquisition takes, and a second
 *  press inside that window used to fall through to start — which
 *  startMeetingCapture's own dedup then swallowed. Net effect: the press
 *  did NOTHING and the meeting kept recording. Anything the user can see
 *  on the pill counts as in-progress. */
function captureInProgress(): boolean {
  const s = getCaptureState();
  return s.active || s.phase === 'starting';
}

export function initCapturePill(opts: PillOptions = {}): void {
  callbacks = opts;
  setMeetingChecks(captureInProgress, opts.inCall ?? (() => false));
  window.addEventListener('parley:capture-state', (ev) => {
    render((ev as CustomEvent<CaptureUiState>).detail);
  });
  // Sync transparency: buffered / uploading / transcribing / ready all
  // re-render the pill; it reads both states every time.
  window.addEventListener('parley:capture-sync', (ev) => {
    render(getCaptureState(), (ev as CustomEvent<CaptureSyncState>).detail);
  });
  // "Transcript ready — tap to open": the whole pill is the target.
  document.getElementById('capture-pill')?.addEventListener('click', (e) => {
    const pill = e.currentTarget as HTMLElement;
    // Any control in the pill handles its own click. The "Agent speaks" select was missing here, so
    // clicking it also opened the sheet over its own menu and no choice could be made.
    if (e.composedPath().some(node => node instanceof HTMLButtonElement || node instanceof HTMLSelectElement)) return;
    if (!pill.classList.contains('ready')) {
      if (pill.querySelector('#meeting-controls:not([hidden])')) openPillSheet();
      return;
    }
    const id = getSyncState().ready?.id;
    if (!id) return;
    try { window.dispatchEvent(new CustomEvent('parley:open-transcript', { detail: { captureId: id } })); } catch { /* non-browser */ }
  });

  document.getElementById('capture-pill-stop')?.addEventListener('click', () => {
    void stopMeetingCapture();
  });
  document.getElementById('capture-pill-pause')?.addEventListener('click', () => {
    const s = getCaptureState();
    if (s.phase === 'paused') {
      const refusal = meetingBlocks(true);
      if (refusal) return showToast(refusal, 'err');
      void resumeMeetingCapture().catch(() => {
        toast('Could not re-acquire the mic — tap resume again.');
      });
    } else {
      pauseMeetingCapture();
    }
  });
  document.getElementById('capture-pill-flag')?.addEventListener('click', () => {
    markMoment();
    // Micro-feedback: flash the flag button.
    const btn = document.getElementById('capture-pill-flag');
    btn?.classList.add('flashed');
    window.setTimeout(() => btn?.classList.remove('flashed'), 400);
  });
  const status = document.querySelector<HTMLElement>('#meeting-controls .meeting-status');
  window.addEventListener(MEETING_STATUS, event => {
    const { captureId, text } = (event as CustomEvent<{ captureId: string | null; text: string }>).detail;
    if (!status || captureId !== getCaptureState().captureId || status.textContent === text) return;
    status.textContent = status.title = text;
    status.dataset.live = String(text === 'Live transcript');
  });
  startWithPreferences = initMeetingLive(startMeetingHere);
  // App-level header button: start ↔ STOP toggle (Regression #2
  // — while a meeting records, its semantics flip to "stop the
  // meeting" and the hover copy says so; render() keeps the title in
  // sync). Stop is the save-everything verb, so no confirm; discard
  // lives in the pill's ··· sheet behind one.
  document.getElementById('btn-capture-header')?.addEventListener('click', () => {
    if (captureInProgress()) void stopMeetingCapture();
    else void startFromUi();
  });
  // ··· sheet holds the non-primary verbs — most importantly discard
  // (B1 destructive-action pass, 2026-08-18 incident: the discard ✕
  // used to sit 10px from stop on the live pill and destroyed a real
  // meeting). The whole confirm → soft-discard → Undo-toast flow
  // lives in pillSheet.ts.
  document.getElementById('capture-pill-more')?.addEventListener('click', () => {
    openPillSheet();
  });

  // External control plane: capture_control envelopes broadcast by
  // POST /api/parley/captures/control. Only a foregrounded page
  // should grab the mic — a background tab starting a recorder would
  // race the visible one.
  window.addEventListener('parley:capture-control', (ev) => {
    const action = (ev as CustomEvent<{ action?: string }>).detail?.action;
    if (document.visibilityState !== 'visible') return;
    // Same in-progress test as the UI toggles: a remote stop that lands
    // while the mic is still coming up must stand the start down, not
    // silently drop and leave the page recording.
    if (action === 'start' && !captureInProgress()) void startFromUi();
    if (action === 'stop' && captureInProgress()) void stopMeetingCapture();
  });

  // Pocket start: /?capture=start (PWA manifest shortcut). Mic-gesture
  // gating on iOS is unproven (Phase-0 scenario e) — a denial degrades
  // to a toast telling the user to tap the mic menu.
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('capture') === 'start') {
      params.delete('capture');
      const qs = params.toString();
      window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : ''));
      void startFromUi();
    }
  } catch { /* URL API hiccup — entry point is best-effort */ }

  // Boot: drain any segments a crashed/reloaded session left in IDB.
  resumePendingUploads();
  render(getCaptureState());
}
