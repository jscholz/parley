/**
 * @fileoverview The call style: what a tap on the call button starts.
 *
 * Two styles (owner, box round 1 — "we only need turn-based vs realtime"):
 *
 *   turn-based  the agent answers after you finish speaking, read aloud.
 *               HOW your speech becomes text is the one "Live transcription"
 *               switch (the synced `dictateRealtime` key, Advanced), shared
 *               with the mic button: on (default) = transcribed while you
 *               speak (the WebRTC call, `talk` / `stream`, with the
 *               two-pass final); off = recorded whole and transcribed when
 *               you stop (the Listen path).
 *   realtime    a speech-to-speech model holds the call and asks the agent
 *               for real work (call mode `live`, docs/LIVE_VOICE.md).
 *
 * The old three-way picker (turn-based / streaming / duplex) folded
 * streaming into turn-based: the two only differed in when the words were
 * transcribed, which is what live dictation already decides for the mic.
 *
 * Only styles this box can do are offered, decided from the speech
 * document alone (speechCapabilities.ts, GET /api/parley/speech/effective).
 * The picker shows only when both are possible.
 *
 * The choice is PER DEVICE (localStorage `parley.callStyle.v2`). A device
 * that picked under the old picker (`parley.callStyle`) is migrated once
 * (migrateLegacyPick): streaming → turn-based with live transcription on,
 * turn-based → turn-based with it off, duplex → realtime. A device that
 * never picked follows the old synced `liveVoice` switch (on → realtime),
 * and live transcription keeps whatever `dictateRealtime` says. Pure
 * functions + the storage accessors; strip-only TS.
 */

import { agentRoleLabel } from '../../config.ts';
import * as speechCaps from '../../speechCapabilities.ts';
import type { SpeechEffective } from '../../speechCapabilities.ts';

export type LiveCallSave = 'full' | 'text' | 'off';

export function liveCallOptions(value: unknown): { liveCallSave: LiveCallSave } {
  return { liveCallSave: value === 'text' || value === 'off' ? value : 'full' };
}

export type CallStyle = 'turn-based' | 'realtime';
export const CALL_STYLES: readonly CallStyle[] = ['turn-based', 'realtime'];

/** The words the picker shows: a name and one line of what it is. */
export const STYLE_TEXT: Record<CallStyle, { label: string; sub: string }> = {
  'turn-based': { label: 'Turn-based', sub: 'The agent answers after you finish speaking, read aloud' },
  realtime: { label: 'Realtime', sub: 'A voice model talks with you and asks the agent' },
};

const STYLE_KEY = 'parley.callStyle.v2';
/** The three-style picker's key (until box round 1). Read once, by the migration. */
export const LEGACY_STYLE_KEY = 'parley.callStyle';

export interface StyleSettings {
  realtime?: unknown;
  liveVoice?: unknown;
  streamingEngine?: unknown;
  tts?: unknown;
  ttsEngine?: unknown;
  dictateRealtime?: unknown;
}

const sttHas = (e: SpeechEffective, cap: string): boolean => !!e.stt && e.stt.capabilities.includes(cap);

/** Live transcription (the one switch for the mic and turn-based calls):
 *  default on. */
export function liveTranscription(s: StyleSettings): boolean {
  return s.dictateRealtime !== false;
}

/** Whether this box can transcribe while you speak / when you stop.
 *  `null` (the speech document not known yet) assumes what every older
 *  box could do. */
export function canTranscribeLive(e: SpeechEffective | null): boolean { return !e || sttHas(e, 'live'); }
export function canTranscribeBatch(e: SpeechEffective | null, s: StyleSettings = {}): boolean {
  return !e || s.streamingEngine === 'local' || sttHas(e, 'batch');
}

/** The styles this box can do now, in picker order. `null` (the speech
 *  document is not known yet) offers turn-based and holds Realtime back
 *  until the server says it has a duplex server. */
export function availableStyles(e: SpeechEffective | null, s: StyleSettings = {}): CallStyle[] {
  const out: CallStyle[] = [];
  if (canTranscribeLive(e) || canTranscribeBatch(e, s)) out.push('turn-based');
  if (e && e.live.configured) out.push('realtime');
  return out;
}

/** What the old synced switch meant, for a device that has not picked. */
export function legacyStyle(s: StyleSettings): CallStyle {
  return s.liveVoice === true ? 'realtime' : 'turn-based';
}

/** One device's pick under the old three-style picker → the new style and,
 *  when that pick also said how to transcribe, the live-transcription
 *  value it implies (null = leave the switch as it is). Pure. */
export function migrateLegacyPick(old: string | null): { style: CallStyle | null; live: boolean | null } {
  if (old === 'streaming') return { style: 'turn-based', live: true };
  if (old === 'turn-based') return { style: 'turn-based', live: false };
  if (old === 'duplex') return { style: 'realtime', live: null };
  return { style: null, live: null };
}

/** The style a tap starts: the wanted one when the box can do it, else the
 *  other one it can. Nothing available → the wanted one (starting it
 *  reports why it cannot). */
export function pickStyle(wanted: CallStyle, available: readonly CallStyle[]): CallStyle {
  if (available.includes(wanted)) return wanted;
  return available.find((x) => x !== wanted) ?? wanted;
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

/** Once per device: carry an old three-style pick over. `setLive` gets the
 *  live-transcription value the old pick implied (if any). Returns what it
 *  did, for the log; the old key is removed so it never runs twice. */
export function migrateStoredStyle(setLive: (on: boolean) => void): { from: string; style: CallStyle | null; live: boolean | null } | null {
  let old: string | null = null;
  try { old = localStorage.getItem(LEGACY_STYLE_KEY); } catch { return null; }
  if (old === null) return null;
  const m = migrateLegacyPick(old);
  if (m.style && storedStyle() === null) rememberStyle(m.style);
  if (m.live !== null) setLive(m.live);
  try { localStorage.removeItem(LEGACY_STYLE_KEY); } catch { /* private mode */ }
  return { from: old, ...m };
}

/** The style the call button starts right now. */
export function effectiveStyle(e: SpeechEffective | null, s: StyleSettings): CallStyle {
  return pickStyle(storedStyle() ?? legacyStyle(s), availableStyles(e, s));
}

/** The WebRTC mode of a turn-based call transcribed live: talk when the
 *  bridge reads replies aloud, stream when this device does (ttsEngine
 *  'local': nothing for the call's audio to carry) or replies are silent. */
export function liveTurnMode(s: StyleSettings): 'talk' | 'stream' {
  return s.tts && s.ttsEngine !== 'local' ? 'talk' : 'stream';
}

/** The WebRTC call mode a style opens; null = a turn-based call
 *  transcribed when you stop (Listen, no WebRTC call). Live transcription
 *  that this box cannot do falls back to the other way, and back. */
export function callModeFor(style: CallStyle, s: StyleSettings, e: SpeechEffective | null = null): 'live' | 'talk' | 'stream' | null {
  if (style === 'realtime') return 'live';
  const live = liveTranscription(s);
  if (live ? canTranscribeLive(e) || !canTranscribeBatch(e, s) : !canTranscribeBatch(e, s)) return liveTurnMode(s);
  return null;
}

/** A video call: only a realtime call sends pictures (to the voice model). */
export function isVideoCall(style: CallStyle, cameraWanted: boolean): boolean {
  return style === 'realtime' && cameraWanted;
}

/** The call button's label for a style (screen readers, tooltips). */
export function callButtonLabel(style: CallStyle, video: boolean): string {
  if (video) return 'Start a video call (realtime)';
  return `Start a call (${STYLE_TEXT[style].label.toLowerCase()})`;
}

/** Which rows the call options menu shows (owner, box round 1). Pure;
 *  unit-tested. The camera only for a realtime call; Live transcription,
 *  Speak replies and Barge only in Advanced mode, and the last two only
 *  where they apply (turn-based: realtime handles interruption and its
 *  own voice). `menu` false = nothing to show: no caret at all. */
export function menuRows(available: readonly CallStyle[], style: CallStyle, advanced: boolean, bargePossible: boolean): {
  picker: boolean; camera: boolean; live: boolean; speak: boolean; barge: boolean; menu: boolean;
} {
  const picker = available.length > 1;
  const camera = style === 'realtime';
  const live = advanced;
  const speak = advanced && style === 'turn-based';
  const barge = advanced && style === 'turn-based' && bargePossible;
  return { picker, camera, live, speak, barge, menu: picker || camera || live || speak || barge };
}

/** The style to start on a tap. The speech document is normally known
 *  (fetched at boot, kept fresh); only when it is not does this ask the
 *  server first, so a stored Realtime is not mistaken for unavailable. */
export async function resolveStyle(
  s: StyleSettings,
  get: () => SpeechEffective | null = speechCaps.get,
  refresh: () => Promise<SpeechEffective | null> = () => speechCaps.refresh(),
): Promise<CallStyle> {
  return (await resolveCall(s, get, refresh)).style;
}

/** The style a tap starts and the call it opens (null mode = Listen). */
export async function resolveCall(
  s: StyleSettings,
  get: () => SpeechEffective | null = speechCaps.get,
  refresh: () => Promise<SpeechEffective | null> = () => speechCaps.refresh(),
): Promise<{ style: CallStyle; mode: 'live' | 'talk' | 'stream' | null }> {
  const e = get() ?? await refresh().catch(() => null);
  const style = effectiveStyle(e, s);
  return { style, mode: callModeFor(style, s, e) };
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
  return `${agentRoleLabel()} unavailable: ${detail || 'server not reachable'}`;
}
