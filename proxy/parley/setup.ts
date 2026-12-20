/**
 * Setup surface — powers the PWA's "connect a model" wizard.
 *
 *   GET  /api/parley/setup/status          → one document the wizard renders
 *   POST /api/parley/setup/connect         → start connecting a chat model (a Flow)
 *   POST /api/parley/setup/probe           → what a self-hosted server offers
 *   GET  /api/parley/setup/flows/{id}      → poll a Flow
 *   POST /api/parley/setup/flows/{id}/cancel
 *   POST /api/parley/setup/speech          → store a speech key (Parley-owned slots)
 *   POST /api/parley/setup/speech/test     → the audio bridge tests a live voice server
 *   POST /api/parley/setup/memory          → choose how memory embeds (the box; memoryEmbeddings.ts)
 *   POST /api/parley/setup                 → legacy stub apply (kept as is)
 *
 * Setup is organised in SLOTS. The chat slot belongs to the agent: when
 * the upstream implements the optional `/v1/setup` extension
 * (docs/ABSTRACT_AGENT_PROTOCOL.md) the proxy passes its answer and its
 * flows through untouched and knows nothing about providers. The speech
 * slot belongs to Parley (this proxy + the audio bridge). Adding a slot
 * is a new entry in the status document, not a rewrite.
 *
 * An upstream without `/v1/setup` behaves exactly as before: the in-tree
 * stub still on its echo LLM (a fresh `npx parleyvoo` / install.sh trial)
 * is offered its own options — synthesised here into the same shape, and
 * applied through the legacy path below — and every other upstream
 * reports needsSetup=false, so the wizard never shows.
 *
 * Persistence of Parley's own choices is the .env file (PARLEY_ENV_FILE
 * when the launcher set one, else <repo>/.env) — the same file start-all
 * loads on boot. Hot-apply: the stub's loopback-only POST /v1/admin/llm,
 * and a caller-provided setDeepgramKey (TTS goes live immediately; mic
 * STT rides the Python audio bridge, which reads the key at ITS boot —
 * PARLEY_AUDIO_RESTART_CMD restarts it, otherwise restart_required says
 * so honestly).
 *
 * Secrets are write-only: accepted in a POST body, never echoed back,
 * never logged, never put in a URL.
 */
import fs from 'node:fs';
import type http from 'node:http';
import { execFile } from 'node:child_process';

import { getUpstream } from './index.ts';
import { buildEffective, buildSpeechStatus, fallbackCatalogue, fetchBridgeCatalogue, planSave, planTest, readEnvFile } from './speechCatalogue.ts';
import type { RawCatalogue, SpeechSource, SpeechStatus } from './speechCatalogue.ts';
import { memoryForSetup } from './memoryEmbeddings.ts';

type SetupDeps = {
  /** Absolute path of the .env file choices persist to. */
  envFile: string;
  /** Upstream agent base URL (the stub in trial installs). */
  upstreamUrl: () => string;
  /** Live-swap the proxy's Deepgram key (TTS route). */
  setDeepgramKey: (key: string) => void;
  /** Current Deepgram key presence (for status). */
  hasDeepgramKey: () => boolean;
  /** Check a speech key with its provider. Tests inject one; the default
   *  asks Deepgram. Throwing = could not reach the provider (non-blocking). */
  validateSpeechKey?: (key: string, envName: string) => Promise<{ ok: boolean; message?: string } | null>;
  /** The audio bridge's base URL — its GET /v1/providers is the speech catalogue. */
  bridgeUrl?: () => string;
  /** Tests: stand in for the bridge's catalogue (null = bridge unreachable). */
  fetchSpeechCatalogue?: () => Promise<RawCatalogue | null>;
  /** Called with the bridge's catalogue after a speech save (null = unreachable). */
  onSpeechChanged?: (catalogue: RawCatalogue | null) => void;
  /** Tests: stand in for the bridge's POST /v1/live/test (null = bridge unreachable). */
  testLiveConnection?: (values: Record<string, string>) => Promise<unknown | null>;
  /** Command that restarts the audio bridge (default: env PARLEY_AUDIO_RESTART_CMD). */
  audioRestartCmd?: () => string;
};

let deps: SetupDeps | null = null;

export function initSetup(d: SetupDeps): void { deps = d; }

// ── helpers ──────────────────────────────────────────────────────────

function json(res: http.ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage, cap = 64 * 1024): Promise<string> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > cap) throw new Error('body too large');
  }
  return raw;
}

/** Upsert KEY=value lines into the env file, preserving everything else
 *  (comments, unrelated keys, ordering). null/'' deletes the key's line.
 *  Values are written verbatim — callers pass plain tokens (API keys,
 *  URLs) that never need quoting. */
export function upsertEnvFile(file: string, patch: Record<string, string | null>): void {
  let lines: string[] = [];
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { /* new file */ }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(/^([A-Z0-9_]+)=/);
    const key = m?.[1];
    if (key && key in patch) {
      seen.add(key);
      const v = patch[key];
      if (v === null || v === '') continue;         // delete
      out.push(`${key}=${v}`);                       // replace
    } else {
      out.push(line);
    }
  }
  // Trim a trailing blank so appends don't accumulate gaps.
  while (out.length && out[out.length - 1] === '') out.pop();
  for (const [key, v] of Object.entries(patch)) {
    if (seen.has(key) || v === null || v === '') continue;
    out.push(`${key}=${v}`);
  }
  // Keys live here: owner-only, also when the file already existed wider.
  fs.writeFileSync(file, out.join('\n') + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* not ours to chmod */ }
}

/** Probe a local Ollama for installed models. Fast-fail: 800ms. */
async function probeOllama(): Promise<{ detected: boolean; models: string[] }> {
  try {
    const r = await fetch('http://127.0.0.1:11434/api/tags', {
      signal: AbortSignal.timeout(800),
    });
    if (!r.ok) return { detected: false, models: [] };
    const data: any = await r.json();
    const models = Array.isArray(data?.models)
      ? data.models.map((m: any) => String(m?.name || '')).filter(Boolean)
      : [];
    return { detected: true, models };
  } catch {
    return { detected: false, models: [] };
  }
}

/** Probe the upstream's /v1/health. The stub reports {llm: <name>};
 *  hermes/openclaw plugins don't — that field's presence identifies a
 *  trial install. */
async function probeUpstream(url: string): Promise<{ ok: boolean; llm: string | null }> {
  try {
    const r = await fetch(`${url.replace(/\/+$/, '')}/v1/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return { ok: false, llm: null };
    const data: any = await r.json();
    return { ok: data?.status === 'ok', llm: typeof data?.llm === 'string' ? data.llm : null };
  } catch {
    return { ok: false, llm: null };
  }
}

// ── handlers ─────────────────────────────────────────────────────────

export async function handleSetupApply(
  req: http.IncomingMessage, res: http.ServerResponse,
): Promise<void> {
  if (!deps) return json(res, 503, { error: 'setup not initialized' });
  let body: any;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return json(res, 400, { error: 'body is not valid JSON' }); }
  const r = await applyLegacy(body);
  json(res, r.code, r.body);
}

/** The stub trial's apply: persist to the env file, hot-swap the stub's LLM. */
async function applyLegacy(body: any): Promise<{ code: number; body: any }> {
  if (!deps) return { code: 503, body: { error: 'setup not initialized' } };
  const out = (code: number, payload: unknown) => ({ code, body: payload });

  const path = String(body?.path || '');
  const envPatch: Record<string, string | null> = {};
  let llmEnv: Record<string, string | null> | null = null;
  let restartRequired = false;

  if (path === 'cloud') {
    const apiKey = String(body?.apiKey || '').trim();
    if (!apiKey) return out(400, { error: 'apiKey required for the cloud path' });
    const baseUrl = String(body?.baseUrl || '').trim();
    const model = String(body?.model || '').trim();
    llmEnv = {
      AGENT_LLM: 'cloud',
      OPENAI_COMPAT_API_KEY: apiKey,
      OPENAI_COMPAT_BASE_URL: baseUrl || null,
      OPENAI_COMPAT_MODEL: model || null,
    };
    Object.assign(envPatch, llmEnv);
  } else if (path === 'gemini') {
    const apiKey = String(body?.apiKey || '').trim();
    if (!apiKey) return out(400, { error: 'apiKey required for the gemini path' });
    llmEnv = {
      AGENT_LLM: 'gemini',
      GEMINI_API_KEY: apiKey,
      GEMINI_MODEL: String(body?.model || '').trim() || null,
    };
    Object.assign(envPatch, llmEnv);
  } else if (path === 'ollama') {
    llmEnv = {
      AGENT_LLM: 'ollama',
      OLLAMA_URL: String(body?.baseUrl || '').trim() || 'http://127.0.0.1:11434',
      OLLAMA_MODEL: String(body?.model || '').trim() || null,
    };
    Object.assign(envPatch, llmEnv);
  } else if (path === 'custom') {
    const platformUrl = String(body?.platformUrl || '').trim();
    if (!platformUrl) return out(400, { error: 'platformUrl required for the custom path' });
    envPatch.PARLEY_PLATFORM_URL = platformUrl;
    const token = String(body?.platformToken || '').trim();
    if (token) envPatch.PARLEY_PLATFORM_TOKEN = token;
    // The proxy binds its upstream at boot — swapping it live would mean
    // re-initing the whole parley module (SSE channel, prefetch, ...).
    // Honest v1: persist + tell the user to restart.
    restartRequired = true;
  } else if (path !== 'voice') {
    return out(400, { error: `unknown path: ${JSON.stringify(path)}` });
  }

  // Voice key rides along with any path (or alone via path='voice').
  const deepgramKey = String(body?.deepgramKey || '').trim();
  if (deepgramKey) envPatch.DEEPGRAM_API_KEY = deepgramKey;
  if (path === 'voice' && !deepgramKey) {
    return out(400, { error: 'deepgramKey required for the voice path' });
  }

  // 1. Persist — same file start-all loads on the next boot.
  try { upsertEnvFile(deps.envFile, envPatch); }
  catch (e: any) {
    return out(500, { error: `could not write ${deps.envFile}: ${e?.message}` });
  }

  // 2. Hot-apply.
  let llm: string | null = null;
  if (llmEnv) {
    try {
      const r = await fetch(`${deps.upstreamUrl().replace(/\/+$/, '')}/v1/admin/llm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ env: llmEnv }),
        signal: AbortSignal.timeout(3000),
      });
      if (r.ok) llm = (await r.json() as any)?.llm ?? null;
      else restartRequired = true;   // persisted; applies on next boot
    } catch {
      restartRequired = true;
    }
  }
  // TTS goes live immediately (the wizard's voice test exercises it).
  // Mic STT rides the Python audio-bridge, which reads the key at ITS
  // boot — the wizard copy sets that expectation; no restart flag here
  // since the text path + TTS are fully usable.
  if (deepgramKey) deps.setDeepgramKey(deepgramKey);

  return out(200, { ok: true, llm, restartRequired, envFile: deps.envFile });
}

// ── the status document ──────────────────────────────────────────────

type SetupField = { name: string; label: string; type: 'secret' | 'text' | 'url'; required: boolean; placeholder?: string; help_url?: string };
type SetupOption = {
  id: string; group: string; label: string; description: string;
  kind: 'api-key' | 'device-code' | 'endpoint';
  fields: SetupField[]; default_model?: string; model_choices?: string[];
};

// ── speech: the audio bridge's catalogue ─────────────────────────────
// What the Voice step offers is declared by the audio bridge (GET
// /v1/providers, audio-bridge/catalogue.py) — see speechCatalogue.ts for
// how it becomes the `speech` part of the status document. Only when the
// bridge does not answer does the proxy fall back to a built-in Deepgram
// entry, and says so (`speech.source: "fallback"`).

const CATALOGUE_TTL_MS = 5_000;
let catalogueCache: { at: number; value: RawCatalogue | null } | null = null;

/** True after a speech save in fallback mode (no bridge to ask what it runs). */
let speechRestartPending = false;

async function bridgeCatalogue(fresh = false): Promise<RawCatalogue | null> {
  if (!fresh && catalogueCache && Date.now() - catalogueCache.at < CATALOGUE_TTL_MS) return catalogueCache.value;
  const value = deps?.fetchSpeechCatalogue
    ? await deps.fetchSpeechCatalogue().catch(() => null)
    : await fetchBridgeCatalogue(deps?.bridgeUrl ? deps.bridgeUrl() : '');
  catalogueCache = { at: Date.now(), value };
  return value;
}

/** The catalogue to render and to validate against, and where it came from. */
async function speechCatalogue(fresh = false): Promise<{ cat: RawCatalogue; source: SpeechSource }> {
  const fromBridge = await bridgeCatalogue(fresh);
  if (fromBridge) return { cat: fromBridge, source: 'bridge' };
  return { cat: fallbackCatalogue(!!deps?.hasDeepgramKey()), source: 'fallback' };
}

async function speechStatus(fresh = false): Promise<SpeechStatus> {
  const { cat, source } = await speechCatalogue(fresh);
  const status = buildSpeechStatus(cat, source, deps ? readEnvFile(deps.envFile) : {}, { fallbackRestartPending: speechRestartPending });
  return { ...status, effective: buildEffective(cat, source, !!deps?.hasDeepgramKey()) };
}

/** GET /api/parley/speech/effective — what speech can do right now: the
 *  provider the audio service runs per slot, its capabilities and voices.
 *  The app decides from this alone which of its speech settings apply. */
export async function handleSpeechEffective(_req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!deps) return json(res, 503, { error: 'setup not initialized' });
  const { cat, source } = await speechCatalogue();
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(buildEffective(cat, source, deps.hasDeepgramKey())));
}

/** Legacy `voice.configured` (the pre-slot bundle): speech to text is set up. */
function speechConfigured(speech: SpeechStatus): boolean {
  return speech.slots.some((sl) => sl.id === 'stt' && (sl.status === 'ready' || sl.status === 'pending'));
}

/** The stub trial's choices in the option shape, so the PWA has one renderer. */
function stubOptions(ollama: { detected: boolean; models: string[] }): SetupOption[] {
  return [
    { id: 'cloud', group: 'key', label: 'OpenRouter or any OpenAI-compatible key', kind: 'api-key',
      description: 'One key, many models. OpenRouter is the default.',
      fields: [
        { name: 'api_key', label: 'API key', type: 'secret', required: true, placeholder: 'sk-or-…', help_url: 'https://openrouter.ai/keys' },
        { name: 'base_url', label: 'Base URL', type: 'url', required: false, placeholder: 'https://openrouter.ai/api/v1' },
        { name: 'model', label: 'Model', type: 'text', required: false, placeholder: 'openrouter/auto' },
      ] },
    { id: 'gemini', group: 'key', label: 'Google Gemini', kind: 'api-key', description: 'A Google AI Studio key.',
      fields: [
        { name: 'api_key', label: 'API key', type: 'secret', required: true, help_url: 'https://aistudio.google.com/apikey' },
        { name: 'model', label: 'Model', type: 'text', required: false },
      ] },
    { id: 'ollama', group: 'self-hosted', label: ollama.detected ? 'Ollama on this computer' : 'Ollama', kind: 'endpoint',
      description: ollama.detected ? `Found, with ${ollama.models.length} model${ollama.models.length === 1 ? '' : 's'} installed. No key needed.` : 'Run models locally. No key, no cloud.',
      fields: [
        { name: 'base_url', label: 'Ollama address', type: 'url', required: false, placeholder: 'http://127.0.0.1:11434' },
        { name: 'model', label: 'Model', type: 'text', required: false, placeholder: 'llama3.2' },
      ],
      ...(ollama.models.length ? { model_choices: ollama.models, default_model: ollama.models[0] } : {}) },
    { id: 'custom', group: 'self-hosted', label: 'My own agent', kind: 'endpoint',
      description: 'Point Parley at any server that speaks /v1/responses. Applies after a restart.',
      fields: [
        { name: 'platform_url', label: 'Agent address', type: 'url', required: true, placeholder: 'http://127.0.0.1:8645' },
        { name: 'platform_token', label: 'Token (optional)', type: 'secret', required: false },
      ] },
  ];
}

/** GET the agent's /v1/setup. null = no setup surface (404, error, no upstream). */
async function agentSetupDoc(detail: boolean): Promise<any | null> {
  const upstream = getUpstream();
  if (!upstream || typeof upstream.extension !== 'function') return null;
  try {
    const r = await upstream.extension('GET', `/v1/setup${detail ? '?detail=1' : ''}`);
    if (r.status !== 200 || !r.body || typeof r.body !== 'object') return null;
    return r.body;
  } catch { return null; }
}

export async function handleSetupStatus(
  req: http.IncomingMessage, res: http.ServerResponse,
): Promise<void> {
  if (!deps) return json(res, 503, { error: 'setup not initialized' });
  const detail = /[?&]detail=1\b/.test(req?.url || '');
  const [speech, agent, memory] = await Promise.all([speechStatus(), agentSetupDoc(detail), memoryForSetup().catch(() => null)]);
  if (agent) {
    const needs = agent.needs_setup === true;
    json(res, 200, {
      needsSetup: needs, needs_setup: needs, source: 'agent',
      chat: agent.chat && typeof agent.chat === 'object' ? agent.chat : { status: 'ready' },
      options: Array.isArray(agent.options) ? agent.options : [],
      speech, restart_required: speech.restart_required,
      // Parley box only: how long-term memory embeds text (absent elsewhere).
      ...(memory ? { memory } : {}),
      // Legacy keys, for a cached older bundle.
      upstream: { ok: true, kind: 'custom', llm: null },
      ollama: { detected: false, models: [] },
      voice: { configured: speechConfigured(speech) },
    });
    return;
  }
  const [upstream, ollama] = await Promise.all([
    probeUpstream(deps.upstreamUrl()),
    probeOllama(),
  ]);
  const isStub = upstream.llm !== null;
  const needsSetup = isStub && (upstream.llm ?? '').startsWith('echo');
  json(res, 200, {
    needsSetup, needs_setup: needsSetup, source: isStub ? 'stub' : 'none',
    chat: isStub
      ? { status: needsSetup ? 'missing' : 'ready', provider: 'stub', provider_label: 'Demo agent', model: upstream.llm }
      : null,
    options: isStub ? stubOptions(ollama) : [],
    speech, restart_required: speech.restart_required,
    upstream: { ok: upstream.ok, kind: isStub ? 'stub' : 'custom', llm: upstream.llm },
    ollama,
    voice: { configured: speechConfigured(speech) },
  });
}

// ── chat slot: pass-through to the agent, stub fallback ──────────────

const FLOW_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

async function readJson(req: http.IncomingMessage): Promise<any | undefined> {
  try {
    const parsed = JSON.parse(await readBody(req) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return undefined; }
}

async function forward(res: http.ServerResponse, method: 'GET' | 'POST', path: string, body?: unknown): Promise<void> {
  const upstream = getUpstream();
  if (!upstream || typeof upstream.extension !== 'function') {
    return json(res, 404, { error: { message: 'agent has no setup surface' } });
  }
  try {
    const r = await upstream.extension(method, path, body);
    json(res, r.status, r.body ?? {});
  } catch (e: any) {
    // The message only: a request body here can carry a key.
    console.warn(`[parley] setup ${method} ${path.replace(/flows\/[^/]+/, 'flows/…')} failed:`, e?.message);
    json(res, 502, { error: { message: 'could not reach the agent' } });
  }
}

/** A stub option applied through the legacy path, answered as a settled Flow. */
async function connectStub(optionId: string, values: Record<string, unknown>, model: string): Promise<{ code: number; body: any }> {
  const v = (k: string) => String(values?.[k] ?? '').trim();
  let legacy: Record<string, string>;
  if (optionId === 'cloud') legacy = { path: 'cloud', apiKey: v('api_key'), baseUrl: v('base_url'), model: model || v('model') };
  else if (optionId === 'gemini') legacy = { path: 'gemini', apiKey: v('api_key'), model: model || v('model') };
  else if (optionId === 'ollama') legacy = { path: 'ollama', baseUrl: v('base_url'), model: model || v('model') };
  else if (optionId === 'custom') legacy = { path: 'custom', platformUrl: v('platform_url'), platformToken: v('platform_token') };
  else return { code: 404, body: { error: { message: 'unknown option' } } };
  const r = await applyLegacy(legacy);
  const now = Date.now() / 1000;
  const flow = { flow_id: null, kind: optionId === 'ollama' || optionId === 'custom' ? 'endpoint' : 'api-key', option_id: optionId, created_at: now, updated_at: now };
  if (r.code !== 200) return { code: r.code === 400 ? 400 : 200, body: r.code === 400 ? { error: { message: String(r.body?.error || 'invalid request') } } : { ...flow, status: 'error', error: String(r.body?.error || 'could not apply') } };
  const message = r.body.restartRequired
    ? 'Saved. Restart Parley to connect.'
    : (r.body.llm ? `Connected: ${r.body.llm}` : 'Saved');
  return { code: 200, body: { ...flow, status: 'done', message } };
}

export async function handleSetupConnect(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!deps) return json(res, 503, { error: 'setup not initialized' });
  const body = await readJson(req);
  if (body === undefined) return json(res, 400, { error: { message: 'body is not valid JSON' } });
  const payload = { option_id: String(body.option_id || ''), values: body.values && typeof body.values === 'object' ? body.values : {},
    ...(typeof body.model === 'string' && body.model.trim() ? { model: body.model.trim() } : {}) };
  const upstream = getUpstream();
  if (upstream && typeof upstream.extension === 'function') {
    try {
      const r = await upstream.extension('POST', '/v1/setup/connect', payload);
      // 404 with no setup document = an upstream without the extension (the stub).
      if (r.status !== 404 || (await agentSetupDoc(false)) !== null) return json(res, r.status, r.body ?? {});
    } catch (e: any) {
      console.warn('[parley] setup connect failed:', e?.message);
      return json(res, 502, { error: { message: 'could not reach the agent' } });
    }
  }
  const r = await connectStub(payload.option_id, payload.values, payload.model || '');
  json(res, r.code, r.body);
}

export async function handleSetupProbe(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await readJson(req);
  if (body === undefined) return json(res, 400, { error: { message: 'body is not valid JSON' } });
  await forward(res, 'POST', '/v1/setup/probe', { option_id: String(body.option_id || ''), values: body.values && typeof body.values === 'object' ? body.values : {} });
}

export async function handleSetupFlow(_req: http.IncomingMessage, res: http.ServerResponse, flowId: string, cancel: boolean): Promise<void> {
  if (!FLOW_ID_RE.test(flowId)) return json(res, 400, { error: { message: 'invalid flow id' } });
  const path = `/v1/setup/flows/${encodeURIComponent(flowId)}`;
  await (cancel ? forward(res, 'POST', `${path}/cancel`, {}) : forward(res, 'GET', path));
}

// ── speech slot: Parley's own ────────────────────────────────────────

/** Cheap, free, read-only key checks, by the env var the key is stored
 *  under. Only providers whose docs show such an endpoint are listed; a key
 *  for any other provider is saved unverified, and the response says so.
 *  Returning null = no check exists; throwing = could not reach the provider. */
const KEY_VALIDATORS: Record<string, (key: string) => Promise<{ ok: boolean; message?: string }>> = {
  DEEPGRAM_API_KEY: async (key) => {
    const r = await fetch('https://api.deepgram.com/v1/projects', {
      headers: { Authorization: `Token ${key}` }, signal: AbortSignal.timeout(6000),
    });
    if (r.status === 401 || r.status === 403) {
      const data: any = await r.json().catch(() => null);
      return { ok: false, message: String(data?.err_msg || data?.message || 'Deepgram did not accept this key.') };
    }
    return { ok: true };
  },
  // GET /v1/models lists models and costs nothing. Only 401 means "bad key":
  // a restricted key can be refused the listing (403) and still do speech.
  PARLEY_OPENAI_SPEECH_KEY: async (key) => {
    const r = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(6000),
    });
    if (r.status === 401) {
      const data: any = await r.json().catch(() => null);
      return { ok: false, message: String(data?.error?.message || 'OpenAI did not accept this key.') };
    }
    return { ok: true };
  },
};

async function validateSpeechKey(key: string, envName: string): Promise<{ ok: boolean; message?: string } | null> {
  if (deps?.validateSpeechKey) return deps.validateSpeechKey(key, envName);
  const check = KEY_VALIDATORS[envName];
  return check ? check(key) : null;
}

/** Split a command line into argv without a shell: whitespace separates,
 *  single or double quotes group. Exported for the unit test. */
export function splitArgv(cmd: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function runRestart(argv: string[]): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => {
      const text = String(stderr || stdout || '').trim().split('\n').slice(-2).join(' ').slice(0, 300);
      if (err) resolve({ ok: false, detail: text || err.message });
      else resolve({ ok: true, detail: text });
    });
  });
}

/** POST /api/parley/setup/speech `{ slot, option_id, values }` — choose a
 *  provider for one speech slot. Validated against the catalogue; the field
 *  values and the slot's selector go to the env file the audio bridge loads
 *  at boot; the bridge is restarted when a restart command is configured;
 *  the answer reports what the bridge says it runs afterwards. */
export async function handleSetupSpeech(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!deps) return json(res, 503, { error: 'setup not initialized' });
  const body = await readJson(req);
  if (body === undefined) return json(res, 400, { error: { message: 'body is not valid JSON' } });
  const { cat, source } = await speechCatalogue(true);
  const plan = planSave(cat, body, readEnvFile(deps.envFile));
  if ('status' in plan) return json(res, plan.status, { error: { message: plan.message } });

  // Check new keys where the provider offers a free read-only endpoint.
  let verified: boolean | null = null;      // null: nothing new to check
  let warning = '';
  for (const [envName, key] of Object.entries(plan.secrets)) {
    // An endpoint's key belongs to the user's own server: nothing to ask.
    if (plan.option.kind === 'endpoint') { verified = false; continue; }
    try {
      const verdict = await validateSpeechKey(key, envName);
      if (verdict === null) { verified = false; continue; }
      if (!verdict.ok) return json(res, 400, { error: { message: verdict.message || `${plan.option.label} did not accept this key.` } });
      if (verified === null) verified = true;
    } catch {
      verified = false;
      warning = `Could not reach ${plan.option.label} to check the key; it was saved as given.`;
    }
  }

  try { upsertEnvFile(deps.envFile, plan.patch); }
  catch (e: any) { return json(res, 500, { error: { message: `could not save: ${e?.code || 'write failed'}` } }); }
  // The proxy's own read-aloud route uses the Deepgram key directly.
  if (plan.secrets.DEEPGRAM_API_KEY) deps.setDeepgramKey(plan.secrets.DEEPGRAM_API_KEY);

  // The bridge reads its environment at boot.
  const cmd = (deps.audioRestartCmd ? deps.audioRestartCmd() : process.env.PARLEY_AUDIO_RESTART_CMD || '').trim();
  let restart: { ran: boolean; ok?: boolean; detail?: string } = { ran: false };
  speechRestartPending = true;
  if (cmd) {
    const argv = splitArgv(cmd);
    const r = argv.length ? await runRestart(argv) : { ok: false, detail: 'empty restart command' };
    restart = { ran: true, ok: r.ok, detail: r.detail };
    if (r.ok) speechRestartPending = false;
    else console.warn('[parley] setup: audio restart command failed:', r.detail);
  }

  // Ask the bridge what it runs now. After a restart it needs a moment to
  // come back; without one its answer is unchanged and the slot reads `pending`.
  let fromBridge = await bridgeCatalogue(true);
  if (restart.ran && restart.ok && source === 'bridge') {
    for (let i = 0; i < 10 && !fromBridge; i++) {
      await new Promise((r) => setTimeout(r, 500));
      fromBridge = await bridgeCatalogue(true);
    }
  }
  try { deps.onSpeechChanged?.(fromBridge); } catch { /* the hook must not fail a save */ }
  const speech = await speechStatus();
  const slot = speech.slots.find((sl) => sl.id === plan.slot.id);
  const state = slot?.options.find((o) => o.id === plan.option.id)?.state ?? null;
  json(res, 200, {
    ok: true, speech, slot: plan.slot.id, option_id: plan.option.id,
    // connected: the audio service runs it now. saved: it starts at the next restart.
    state: state === 'current' ? 'connected' : 'saved',
    restart_required: speech.restart_required, restart,
    ...(verified === null ? {} : { verified }),
    ...(warning ? { warning } : {}),
  });
}

const LIVE_TEST_TIMEOUT_MS = 30_000;

/** The bridge's answer to a test that it refused because another one is
 *  running (HTTP 429): one test at a time (audio-bridge/live_test.py). */
export const LIVE_TEST_BUSY = Symbol('live-test-busy');

async function bridgeLiveTest(values: Record<string, string>): Promise<unknown | null> {
  if (deps?.testLiveConnection) return deps.testLiveConnection(values);
  const base = deps?.bridgeUrl ? deps.bridgeUrl() : '';
  if (!base) return null;
  try {
    const r = await fetch(new URL('/v1/live/test', base).toString(), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values }), signal: AbortSignal.timeout(LIVE_TEST_TIMEOUT_MS),
      // The bridge's own route: never follow a redirect away from it.
      redirect: 'manual',
    });
    if (r.status === 429) return LIVE_TEST_BUSY;
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

/** `text` with every one of `secrets` (the values the person typed) cut
 *  out. The bridge already never forwards a server's own words; this is
 *  the second lock on the same door (duplex #5). */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const sec of secrets) {
    if (sec && sec.length >= 4) out = out.split(sec).join('[redacted]');
  }
  return out;
}

/** The bridge's answer, kept to the fields the screen shows (and nothing
 *  that could carry a key: `secrets` are cut out of the words). */
export function cleanLiveTest(doc: any, secrets: readonly string[] = []): Record<string, unknown> | null {
  const states = ['reachable', 'busy', 'refused', 'unreachable', 'failed', 'not_configured'];
  if (!doc || typeof doc !== 'object' || !states.includes(doc.state)) return null;
  const c = doc.checks && typeof doc.checks === 'object' ? doc.checks : {};
  const tri = (v: unknown) => (v === true ? true : v === false ? false : null);
  const audio = c.audio && typeof c.audio === 'object'
    ? { ok: c.audio.ok === true, ms: Number.isFinite(c.audio.ms) ? Math.round(c.audio.ms) : null, event: typeof c.audio.event === 'string' ? c.audio.event : null }
    : null;
  const h = doc.health && typeof doc.health === 'object' ? doc.health : null;
  const health = h ? {
    ready: h.ready === true, busy: h.busy === true,
    ...(Number.isInteger(h.conversations) ? { conversations: h.conversations } : {}),
    ...(Number.isInteger(h.max_conversations) ? { max_conversations: h.max_conversations } : {}),
  } : null;
  return {
    state: doc.state, detail: typeof doc.detail === 'string' ? redactSecrets(doc.detail, secrets).slice(0, 300) : '',
    server: typeof doc.server === 'string' ? doc.server.replace(/[?#].*$/, '').slice(0, 300) : '',
    checks: { reachable: tri(c.reachable), session: tri(c.session), audio },
    health,
  };
}

/** POST /api/parley/setup/speech/test `{ slot: 'live', option_id, values }`
 *  — "Test connection" for a live voice server. The AUDIO BRIDGE runs the
 *  test (audio-bridge/live_test.py): it is the machine that has to reach
 *  the server in a call. Nothing is saved. No values typed = test what is
 *  saved and running. */
export async function handleSetupSpeechTest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!deps) return json(res, 503, { error: 'setup not initialized' });
  const body = await readJson(req);
  if (body === undefined) return json(res, 400, { error: { message: 'body is not valid JSON' } });
  const { cat, source } = await speechCatalogue();
  if (source !== 'bridge') return json(res, 502, { error: { message: 'The audio service is not answering, so it cannot test a server right now.' } });
  const plan = planTest(cat, body);
  if ('status' in plan) return json(res, plan.status, { error: { message: plan.message } });
  const answer = await bridgeLiveTest(plan.values);
  if (answer === LIVE_TEST_BUSY) return json(res, 429, { error: { message: 'Another connection test is running. Try again in a moment.' } });
  const secrets = plan.option.fields.filter((f) => f.type === 'secret').map((f) => plan.values[f.name]).filter(Boolean);
  const result = cleanLiveTest(answer, secrets);
  if (!result) return json(res, 502, { error: { message: 'The audio service did not run the test (it may need a restart to learn how).' } });
  json(res, 200, { ok: true, ...result });
}

/** Test seam: forget module state between rigs. */
export function __resetSetupForTest(): void { speechRestartPending = false; catalogueCache = null; }
