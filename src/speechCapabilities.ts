/**
 * @fileoverview What speech can do right now, and which settings that makes
 * meaningful.
 *
 * The owner, 2026-12-19: "that whole concept [key terms] might be specific
 * to the model provider … we need to find a way to make what's presented in
 * settings a function of the user's install path."
 *
 * ONE document decides it: GET /api/parley/speech/effective — the provider
 * the audio service runs per slot, the capabilities that provider declares
 * and its voices (built by the server from the audio bridge's catalogue).
 * Nothing here names a provider: a row is shown because the current
 * provider declares the capability the row needs.
 *
 * Rules (docs: the round-4 inventory in the setup-wizard work):
 *  - a setting the current provider cannot honour is HIDDEN, not greyed;
 *    its stored value is kept, and is not sent;
 *  - with no provider at all the Voice section is one row pointing at
 *    Voice services;
 *  - unknown (the document could not be fetched) hides nothing: a setting
 *    must never vanish because of a network blip, and the server ignores
 *    what its provider cannot use anyway.
 *
 * Pure decisions + a small cache; the DOM work lives in settings.ts.
 */
import { apiUrl } from './apiBase.ts';

export interface Voice { id: string; label: string }
export interface SpeechEffective {
  source?: 'bridge' | 'fallback';
  stt: { provider: string; label: string; capabilities: string[] } | null;
  tts: { provider: string; label: string; capabilities: string[]; voices: Voice[] | null } | null;
  live: { configured: boolean };
  read_aloud: { available: boolean; voices: Voice[] };
}

/** Speech settings whose meaning depends on the provider. The ids are the
 *  `data-speech-needs` values on rows in index.html and the call menu. */
export type SpeechFeature =
  | 'keyterms'        // vocabulary biasing
  | 'two-pass'        // live dictation re-transcribed in one pass on stop
  | 'diarize'         // speaker labels in meeting transcripts
  | 'live-stt'        // live dictation / live calls (streaming transcription)
  | 'server-voice'    // a voice to pick for the server's text to speech
  | 'live-voice';     // the speech-to-speech call mode

const sttHas = (e: SpeechEffective, cap: string): boolean => !!e.stt && e.stt.capabilities.includes(cap);

/** Does the current speech setup make `feature` meaningful? `null` (not
 *  known yet) answers true for everything: hide nothing on a guess. */
export function supports(e: SpeechEffective | null, feature: SpeechFeature): boolean {
  if (!e) return true;
  switch (feature) {
    case 'keyterms': return sttHas(e, 'keyterms');
    case 'two-pass': return sttHas(e, 'live') && sttHas(e, 'batch');
    case 'diarize': return sttHas(e, 'diarize');
    case 'live-stt': return sttHas(e, 'live');
    case 'server-voice': return serverVoices(e).length > 0;
    case 'live-voice': return e.live.configured;
    default: return true;
  }
}

/** No speech provider of any kind is set up on the server. */
export function nothingConfigured(e: SpeechEffective | null): boolean {
  return !!e && !e.stt && !e.tts && !e.live.configured && !e.read_aloud.available;
}

/** The provider whose voices the "TTS voice (server)" picker lists: the
 *  one that speaks in calls; without one, the read-aloud route's. */
export function voiceProvider(e: SpeechEffective | null): { id: string; label: string; voices: Voice[] } | null {
  if (!e) return null;
  if (e.tts) return { id: e.tts.provider, label: e.tts.label, voices: e.tts.voices || [] };
  if (e.read_aloud.available) return { id: READ_ALOUD_PROVIDER, label: 'Deepgram Aura', voices: e.read_aloud.voices };
  return null;
}

export function serverVoices(e: SpeechEffective | null): Voice[] {
  return voiceProvider(e)?.voices || [];
}

/** The provider id whose voice lives in the legacy `voice` setting (and is
 *  what the read-aloud route outside calls speaks in). Every other
 *  provider's choice lives in `ttsVoices[<id>]`, so they never overwrite
 *  each other. This is storage layout, not a visibility rule. */
export const READ_ALOUD_PROVIDER = 'deepgram_aura';

export interface VoiceSettings { voice?: string; ttsVoices?: Record<string, string> | null }

/** The stored voice for the current provider ('' = the provider's default). */
export function storedVoice(e: SpeechEffective | null, s: VoiceSettings): string {
  const p = voiceProvider(e);
  if (!p || p.id === READ_ALOUD_PROVIDER) return s.voice || '';
  const v = (s.ttsVoices && typeof s.ttsVoices === 'object' ? s.ttsVoices[p.id] : '') || '';
  return p.voices.some((x) => x.id === v) ? v : '';
}

/** The settings patch that stores `voiceId` for the current provider. */
export function voicePatch(e: SpeechEffective | null, s: VoiceSettings, voiceId: string): Partial<{ voice: string; ttsVoices: Record<string, string> }> {
  const p = voiceProvider(e);
  if (!p || p.id === READ_ALOUD_PROVIDER) return { voice: voiceId };
  return { ttsVoices: { ...(s.ttsVoices && typeof s.ttsVoices === 'object' ? s.ttsVoices : {}), [p.id]: voiceId } };
}

/** The voice to ask a CALL for. `assigned` is a per-chat voice (an Aura
 *  id): it only applies while the calls speak in that provider. Unknown
 *  setup → what the app always sent; the server drops a foreign voice. */
export function voiceForCall(e: SpeechEffective | null, s: VoiceSettings, assigned?: string | null): string {
  if (!e) return assigned || s.voice || '';
  if (!e.tts) return '';
  if (e.tts.provider === READ_ALOUD_PROVIDER) return assigned || s.voice || '';
  return storedVoice(e, s);
}

// ── cache ────────────────────────────────────────────────────────────

let current: SpeechEffective | null = null;
let fetchedAt = 0;
let inflight: Promise<SpeechEffective | null> | null = null;
const MAX_AGE_MS = 60_000;
export const CHANGED_EVENT = 'parley:speech-changed';

function sane(doc: any): SpeechEffective | null {
  if (!doc || typeof doc !== 'object' || !doc.live || !doc.read_aloud) return null;
  const caps = (x: any) => (Array.isArray(x?.capabilities) ? x.capabilities.map(String) : []);
  const voices = (v: any): Voice[] => (Array.isArray(v) ? v.filter((x) => x && typeof x.id === 'string').map((x) => ({ id: x.id, label: String(x.label || x.id) })) : []);
  return {
    source: doc.source,
    stt: doc.stt && typeof doc.stt.provider === 'string' ? { provider: doc.stt.provider, label: String(doc.stt.label || doc.stt.provider), capabilities: caps(doc.stt) } : null,
    tts: doc.tts && typeof doc.tts.provider === 'string'
      ? { provider: doc.tts.provider, label: String(doc.tts.label || doc.tts.provider), capabilities: caps(doc.tts), voices: doc.tts.voices == null ? null : voices(doc.tts.voices) }
      : null,
    live: { configured: doc.live.configured === true },
    read_aloud: { available: doc.read_aloud.available === true, voices: voices(doc.read_aloud.voices) },
  };
}

/** What is known now (null until the first answer). */
export function get(): SpeechEffective | null { return current; }

/** Take a document the server just sent (a Voice services save answers
 *  with it) and tell the app. */
export function set(doc: unknown): void {
  const next = sane(doc);
  if (!next) return;
  const changed = JSON.stringify(next) !== JSON.stringify(current);
  current = next;
  fetchedAt = Date.now();
  if (changed && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
}

/** Ask the server. Never throws; a failure keeps what was known. */
export function refresh(force = false, fetchImpl: typeof fetch = fetch): Promise<SpeechEffective | null> {
  if (!force && current && Date.now() - fetchedAt < MAX_AGE_MS) return Promise.resolve(current);
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const r = await fetchImpl(apiUrl('/api/parley/speech/effective'), { signal: AbortSignal.timeout(4000) });
      if (r.ok) set(await r.json());
    } catch { /* keep the last answer */ }
    inflight = null;
    return current;
  })();
  return inflight;
}

/** Test seam. */
export function _resetForTest(): void { current = null; fetchedAt = 0; inflight = null; }
