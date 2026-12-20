/**
 * @fileoverview The call style: what a tap on the call button starts.
 *
 * Three styles, one picker (the popover on the call button; owner,
 * 2026-12-20, "like Meet's call options"):
 *
 *   turn-based  each turn is recorded whole and sent when you stop
 *               (the Listen path: local recorder → transcription → agent)
 *   streaming   a WebRTC call with live speech-to-text, replies spoken by
 *               the server's text-to-speech (call modes `talk` / `stream`)
 *   duplex      a speech-to-speech model holds the call and asks your
 *               agent for real work (call mode `live`, docs/LIVE_VOICE.md)
 *
 * Only styles this box can do are offered, decided from the speech
 * document alone (speechCapabilities.ts, GET /api/parley/speech/effective):
 * a box with a duplex server and no speech-to-text offers Duplex only, and
 * can start it — the old `realtime` switch gated every WebRTC call on
 * streaming speech-to-text, so such a box could not call at all.
 *
 * The choice is PER DEVICE (localStorage), not synced: a laptop with good
 * headphones and a phone on a bike want different things. Until this device
 * picks, the old synced switches say what it was doing (`liveVoice` →
 * duplex, `realtime` on → streaming, off → turn-based) — read, never
 * rewritten, so a device that never opens the picker keeps behaving as it
 * did. Pure functions + the two storage accessors; strip-only TS.
 */

import * as speechCaps from '../../speechCapabilities.ts';
import type { SpeechEffective } from '../../speechCapabilities.ts';

export type CallStyle = 'turn-based' | 'streaming' | 'duplex';
export const CALL_STYLES: readonly CallStyle[] = ['turn-based', 'streaming', 'duplex'];

/** The words the picker shows: a name and one line of what it is. */
export const STYLE_TEXT: Record<CallStyle, { label: string; sub: string }> = {
  'turn-based': { label: 'Turn-based', sub: 'Each turn is sent when you stop talking' },
  streaming: { label: 'Streaming', sub: 'Live transcript; replies read aloud' },
  duplex: { label: 'Duplex', sub: 'A voice model talks with you and asks your agent' },
};

const STYLE_KEY = 'parley.callStyle';

export interface StyleSettings {
  realtime?: unknown;
  liveVoice?: unknown;
  streamingEngine?: unknown;
  tts?: unknown;
  ttsEngine?: unknown;
}

const sttHas = (e: SpeechEffective, cap: string): boolean => !!e.stt && e.stt.capabilities.includes(cap);

/** The styles this box can do now, in picker order. `null` (the speech
 *  document is not known yet) offers what every older box could do and
 *  holds Duplex back until the server says it has a duplex server. */
export function availableStyles(e: SpeechEffective | null, s: StyleSettings = {}): CallStyle[] {
  const out: CallStyle[] = [];
  // Turn-based transcribes a finished recording: a server provider that
  // does batch, or this device's own engine.
  if (!e || s.streamingEngine === 'local' || sttHas(e, 'batch')) out.push('turn-based');
  // Streaming transcribes as you speak, on the server.
  if (!e || sttHas(e, 'live')) out.push('streaming');
  if (e && e.live.configured) out.push('duplex');
  return out;
}

/** What the old synced switches meant, for a device that has not picked. */
export function legacyStyle(s: StyleSettings): CallStyle {
  if (s.liveVoice === true) return 'duplex';
  return s.realtime === false ? 'turn-based' : 'streaming';
}

/** The style a tap starts: the wanted one when the box can do it, else the
 *  nearest one it can. Nothing available → the wanted one (starting it
 *  reports why it cannot). */
export function pickStyle(wanted: CallStyle, available: readonly CallStyle[]): CallStyle {
  if (available.includes(wanted)) return wanted;
  const order: CallStyle[] = wanted === 'duplex' ? ['streaming', 'turn-based']
    : wanted === 'streaming' ? ['turn-based', 'duplex']
    : ['streaming', 'duplex'];
  return order.find((x) => available.includes(x)) ?? wanted;
}

/** This device's pick, or null when it has not made one. */
export function storedStyle(): CallStyle | null {
  try {
    const v = localStorage.getItem(STYLE_KEY);
    return (CALL_STYLES as readonly string[]).includes(v || '') ? v as CallStyle : null;
  } catch { return null; }
}

export function rememberStyle(style: CallStyle): void {
  try { localStorage.setItem(STYLE_KEY, style); } catch { /* private mode: this session only */ }
}

/** The style the call button starts right now. */
export function effectiveStyle(e: SpeechEffective | null, s: StyleSettings): CallStyle {
  return pickStyle(storedStyle() ?? legacyStyle(s), availableStyles(e, s));
}

/** The WebRTC call mode a style opens; null = turn-based (no WebRTC call). */
export function callModeFor(style: CallStyle, s: StyleSettings): 'live' | 'talk' | 'stream' | null {
  if (style === 'duplex') return 'live';
  if (style === 'turn-based') return null;
  // Talk needs the bridge to be the voice; with this device's own voice
  // (ttsEngine 'local') there is nothing for the call's audio to carry.
  return s.tts && s.ttsEngine !== 'local' ? 'talk' : 'stream';
}

/** A video call: only a duplex call sends pictures (to the voice model). */
export function isVideoCall(style: CallStyle, cameraWanted: boolean): boolean {
  return style === 'duplex' && cameraWanted;
}

/** The call button's label for a style (screen readers, tooltips). */
export function callButtonLabel(style: CallStyle, video: boolean): string {
  if (video) return 'Start a video call (duplex)';
  return `Start a call (${STYLE_TEXT[style].label.toLowerCase()})`;
}

/** The style to start on a tap. The speech document is normally known
 *  (fetched at boot, kept fresh); only when it is not does this ask the
 *  server first, so a stored Duplex is not mistaken for unavailable. */
export async function resolveStyle(
  s: StyleSettings,
  get: () => SpeechEffective | null = speechCaps.get,
  refresh: () => Promise<SpeechEffective | null> = () => speechCaps.refresh(),
): Promise<CallStyle> {
  const e = get() ?? await refresh().catch(() => null);
  return effectiveStyle(e, s);
}

/** Whether a pointer press on the call button is one that starts or ends a
 *  call: the primary button only, and not a macOS ctrl-click (both of those
 *  open the call options through `contextmenu`). Touch and pen presses
 *  report button 0. Pure. */
export function isCallPress(e: { button?: number; ctrlKey?: boolean; pointerType?: string }): boolean {
  if ((e.button ?? 0) !== 0) return false;
  if (e.ctrlKey && e.pointerType !== 'touch') return false;
  return true;
}

/** What the status line says when a live (duplex) call ends on the server's
 *  side: `failed` (the server is gone or busy for good) or `ended` (it
 *  closed the session: `idle` = nobody spoke for a while, `max_seconds` =
 *  the server's limit on one call). Pure. */
export function liveEndMessage(state: string, detail?: string): string {
  if (state === 'ended') {
    if (detail === 'idle') return 'Call ended: nobody spoke for a while.';
    if (detail === 'max_seconds') return 'Call ended: it reached the live voice server’s time limit.';
    return `Call ended${detail ? `: ${detail}` : ''}.`;
  }
  return `Live voice unavailable: ${detail || 'server not reachable'}`;
}
