/**
 * @fileoverview Status line + connection banner. Two surfaces:
 *
 *  1. Primary line: an aria-live region, SHOWN as a banner only while the
 *     connection is lost or an error note is fresh (see syncBanner). Callers use setStatus(msg, kind)
 *     to push a specific label (e.g. "Listening", "Speaking", "Reconnecting…").
 *     setState(state, ctx) is a higher-level helper that maps a known network
 *     state to a consistent text + kind, so multiple call sites stay aligned
 *     ("Weak signal" always renders the same way).
 *
 *  2. Debug line: only rendered when `?debug=1` or `localStorage.parley_debug=1`.
 *     Callers use setDebugStatus(msg) to push a raw diagnostic hint — last WS
 *     event, last fetch result, etc. Keeps the primary line clean for the
 *     curated user-visible narrative while still surfacing detail during dev.
 */

import { isDebugEnabled } from './util/log.ts';

let statusEl = null;
let textEl = null;
let debugEl = null;

/** Human-readable network states surfaced by setState(). Feature code
 *  (mic listening, TTS speaking) continues to use setStatus() directly;
 *  setState covers the connectivity narrative the user needs to reason
 *  about weak-signal / queue state. */
export type NetworkState =
  | 'notConnected'
  | 'connecting'
  | 'connected'
  | 'syncing'
  | 'reconnecting'
  /** HTTP requests are being answered but the live stream is down —
   *  sends and uploads work; replies arrive on the next sync. */
  | 'degraded'
  | 'weakSignal'
  | 'stalled'
  | 'offline';

export interface StateContext {
  /** Seconds remaining before next reconnect attempt. */
  retryIn?: number;
  /** Number of outbox items waiting to send. */
  queuedCount?: number;
  /** Total audio duration queued (ms). */
  queuedAudioMs?: number;
  /** Seconds of dictation buffered locally (sttBackfill ring). */
  bufferedSeconds?: number;
  /** Short reason the queue isn't draining ("slow link — retry 2 with a
   *  longer budget"). Queued counts alone can't distinguish a slow
   *  upload from being offline; the user needs to know which. */
  reason?: string;
}

export function init(els) {
  statusEl = els.status;
  textEl = els.statusText;
  // Debug line gets created lazily under the primary status so it only
  // costs a DOM node when the flag is on.
  if (isDebugEnabled() && statusEl?.parentElement) {
    debugEl = document.createElement('span');
    debugEl.className = 'status-debug';
    debugEl.style.cssText = 'display:block;font-size:10px;color:var(--muted);font-family:var(--font-mono);margin-top:2px;max-width:60vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    statusEl.parentElement.appendChild(debugEl);
  }
}

function fmtMmSs(ms) {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

/**
 * @param {string} msg
 * @param {'ok'|'live'|'err'|undefined} [kind]
 */
export function setStatus(msg, kind?: 'ok' | 'live' | 'err') {
  if (textEl) textEl.textContent = msg;
  if (statusEl) {
    statusEl.classList.remove('ok', 'live', 'err');
    if (kind) statusEl.classList.add(kind);
  }
  // An error note ("Send failed: …", "Start a call or recording first")
  // shows on the banner for a few seconds even while connected; any
  // other note only updates the (visually hidden) live region.
  if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = null; }
  transientErr = kind === 'err';
  if (transientErr) {
    bannerTimer = setTimeout(() => { bannerTimer = null; transientErr = false; syncBanner(); }, TRANSIENT_ERR_MS);
  }
  syncBanner();
}

// ── Connection banner (spec A2, 2026-12-16) ──────────────────────────
// The header no longer says "Connected": the status element is a banner
// that SHOWS only while the connection is lost — the gateway stream is
// down, or the outbox reports reconnecting / stalled / offline / weak /
// live-updates-paused — or for a few seconds after an error note. At
// rest it stays in the DOM, visually hidden, as the aria-live region.
const TRANSIENT_ERR_MS = 6000;
let gatewayLost = false;
let networkLost = false;
let transientErr = false;
let bannerTimer: ReturnType<typeof setTimeout> | null = null;

/** True while the banner is showing. */
export function isBannerShown(): boolean {
  return gatewayLost || networkLost || transientErr;
}

// Route reconnect notices into the meeting pill while recording. Keep
// unrelated errors and outbox warnings visible in the normal banner.
let meetingNotice: ((lost: boolean) => void) | undefined;
export function routeMeetingReconnect(notify?: (lost: boolean) => void): void {
  meetingNotice = notify;
  syncBanner();
}

function syncBanner(): void {
  if (!statusEl) return;
  const reconnect = isBannerShown() && !transientErr && /reconnecting/i.test(textEl?.textContent || '');
  meetingNotice?.(reconnect);
  const shown = isBannerShown() && !(meetingNotice && reconnect);
  statusEl.classList.toggle('shown', shown);
  try { document.body.classList.toggle('conn-banner-shown', shown); } catch { /* non-browser */ }
}

/** The gateway's live stream went down (true) or came back (false).
 *  main.ts's backend onStatus is the one caller. */
export function setConnectionLost(lost: boolean): void {
  gatewayLost = lost;
  syncBanner();
}

const LOST_STATES: ReadonlySet<NetworkState> = new Set<NetworkState>([
  'notConnected', 'reconnecting', 'degraded', 'weakSignal', 'stalled', 'offline',
]);

/** Map a network state to its canonical label + visual kind. Used by
 *  main.ts / backend adapters so the same state always renders the same
 *  way — easier to reason about at a glance. */
export function setState(state: NetworkState, ctx: StateContext = {}) {
  networkLost = LOST_STATES.has(state);
  setStateText(state, ctx);
  syncBanner();
}

function setStateText(state: NetworkState, ctx: StateContext): void {
  switch (state) {
    case 'notConnected': setStatus('Not connected'); return;
    case 'connecting': setStatus('Connecting…', 'live'); return;
    case 'connected': {
      // If there's a queue or a buffer, the user wants to see that —
      // "Connected" alone would miss a signal about pending work.
      const parts: string[] = ['Connected'];
      if (ctx.queuedCount && ctx.queuedCount > 0) {
        const dur = ctx.queuedAudioMs ? ` (${fmtMmSs(ctx.queuedAudioMs)} audio)` : '';
        parts.push(`— ${ctx.queuedCount} queued${dur}`);
      }
      if (ctx.bufferedSeconds && ctx.bufferedSeconds > 1) {
        parts.push(`— ${ctx.bufferedSeconds.toFixed(0)}s buffered`);
      }
      if (ctx.reason && ctx.queuedCount) parts.push(`· ${ctx.reason}`);
      setStatus(parts.join(' '), 'ok');
      return;
    }
    case 'syncing': setStatus('Syncing…', 'live'); return;
    case 'reconnecting': {
      const txt = ctx.retryIn != null ? `Reconnecting in ${ctx.retryIn}s` : 'Reconnecting…';
      setStatus(txt, 'live');
      return;
    }
    case 'degraded': {
      const parts: string[] = ['Connected — live updates paused'];
      if (ctx.queuedCount && ctx.queuedCount > 0) {
        const dur = ctx.queuedAudioMs ? ` (${fmtMmSs(ctx.queuedAudioMs)} audio)` : '';
        parts.push(`· ${ctx.queuedCount} queued${dur}`);
      }
      setStatus(parts.join(' '), 'live');
      return;
    }
    case 'weakSignal': setStatus('Weak signal', 'err'); return;
    case 'stalled': {
      const dur = ctx.queuedAudioMs ? ` (${fmtMmSs(ctx.queuedAudioMs)})` : '';
      const why = ctx.reason ? ` · ${ctx.reason}` : '';
      setStatus(`Stalled — ${ctx.queuedCount ?? '?'} queued${dur}${why}`, 'err');
      return;
    }
    case 'offline': setStatus('Offline', 'err'); return;
  }
}

/** Secondary diagnostic line. No-op unless debug flag is on. Caller
 *  should include source + short summary (e.g. "ws: res ok",
 *  "tts: synth 412ms", "dg: msg Results is_final"). Line truncates
 *  via CSS ellipsis if it overflows. */
export function setDebugStatus(msg: string) {
  if (debugEl) debugEl.textContent = msg;
}
