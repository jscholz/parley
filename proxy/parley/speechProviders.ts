// GET /api/parley/speech/providers
//
// The audio bridge's provider catalogue (audio-bridge/catalogue.py,
// GET /v1/providers), passed through unchanged: which speech-to-text,
// text-to-speech and live-voice providers exist, what each needs, and
// which is selected. It carries environment variable NAMES for a setup
// screen to fill, never a value, so there is nothing to strip here.

export interface SpeechProvidersDeps {
  bridgeUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function json(res: any, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function handleSpeechProviders(_req: any, res: any, deps: SpeechProvidersDeps): Promise<void> {
  const fetchFn = deps.fetchImpl ?? fetch;
  let upstream: Response;
  try {
    upstream = await fetchFn(new URL('/v1/providers', deps.bridgeUrl).toString(), {
      signal: AbortSignal.timeout(deps.timeoutMs ?? 5000),
    });
  } catch (e: any) {
    return json(res, 502, { error: `audio bridge unreachable: ${e?.message || String(e)}` });
  }
  let body: any = null;
  try { body = await upstream.json(); } catch { /* not JSON: reported below */ }
  if (!upstream.ok) {
    // An older bridge has no catalogue route (404): say so plainly.
    const detail = body?.error?.message || body?.error || `audio bridge answered ${upstream.status}`;
    return json(res, upstream.status === 404 ? 501 : 502, { error: String(detail) });
  }
  if (!body || !Array.isArray(body.slots)) {
    return json(res, 502, { error: 'audio bridge sent no provider catalogue' });
  }
  return json(res, 200, body);
}
