/**
 * @fileoverview Live voice (speech-to-speech) as a call mode.
 *
 * A call opens in `live` mode when the user has turned Live voice on AND
 * the server has a live provider configured; otherwise it opens as it
 * always did (`talk` when replies are spoken by the bridge, `stream`
 * when they are not). The server side is docs/LIVE_VOICE.md.
 *
 * "Configured" comes from the one place that knows: the audio bridge's
 * provider catalogue (GET /api/parley/speech/providers, slot `live`).
 * It is fetched when the setting is on and cached for a minute, so the
 * call button does not wait on the network inside a tap.
 */

import { apiUrl } from '../../apiBase.ts';

export type CallModeChoice = 'stream' | 'talk' | 'live';

interface CallModeSettings {
  tts?: unknown;
  ttsEngine?: unknown;
  liveVoice?: unknown;
}

const CACHE_MS = 60_000;
const FETCH_TIMEOUT_MS = 1500;

let cached: boolean | null = null;
let cachedAt = 0;
let inflight: Promise<boolean> | null = null;

/** Whether a provider catalogue says live voice can be used. */
export function liveConfiguredFrom(catalogue: any): boolean {
  const slots = Array.isArray(catalogue?.slots) ? catalogue.slots : [];
  const live = slots.find((s: any) => s && s.id === 'live');
  return !!(live && live.current && live.current.configured === true);
}

/** The mode a call opens in. Pure: the same inputs always give the same mode. */
export function chooseCallMode(s: CallModeSettings, liveConfigured: boolean): CallModeChoice {
  if (s.liveVoice === true && liveConfigured) return 'live';
  // Talk needs the bridge to be the voice; with this device's own voice
  // (ttsEngine 'local') there is nothing for the call's audio to carry.
  return s.tts && s.ttsEngine !== 'local' ? 'talk' : 'stream';
}

/** Ask the server whether live voice is configured. Never throws:
 *  unreachable, old or slow servers all mean "no". */
export function refresh(fetchImpl: typeof fetch = fetch, now: number = Date.now()): Promise<boolean> {
  if (inflight) return inflight;
  inflight = (async () => {
    let value = false;
    try {
      const res = await fetchImpl(apiUrl('/api/parley/speech/providers'), {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.ok) value = liveConfiguredFrom(await res.json());
    } catch { /* not configured, as far as this call is concerned */ }
    cached = value;
    cachedAt = now;
    inflight = null;
    return value;
  })();
  return inflight;
}

/** The mode to open now. Only asks the server when Live voice is on. */
export async function resolveCallMode(
  s: CallModeSettings,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<CallModeChoice> {
  if (s.liveVoice !== true) return chooseCallMode(s, false);
  const fresh = cached !== null && now - cachedAt < CACHE_MS;
  const configured = fresh ? (cached as boolean) : await refresh(fetchImpl, now);
  return chooseCallMode(s, configured);
}

/** Warm the answer ahead of the first tap. Cheap to call often: it asks
 *  only when the setting is on and the cached answer is missing or old. */
export function prefetch(s: CallModeSettings, now: number = Date.now()): void {
  if (s.liveVoice !== true) return;
  if (cached !== null && now - cachedAt < CACHE_MS) return;
  void refresh(fetch, now);
}

/** Test seam. */
export function _resetForTest(): void {
  cached = null;
  cachedAt = 0;
  inflight = null;
}
