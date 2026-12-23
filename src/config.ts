/**
 * @fileoverview Runtime config, loaded from server /config endpoint.
 * Replaces hardcoded keys in the HTML.
 */

/**
 * @typedef {Object} RuntimeConfig
 * @property {string} gwToken
 * @property {string} [mapsEmbedKey]
 * @property {string} [appName]
 * @property {string} [backend] - Which BackendAdapter to load ('openclaw', 'openai-compat', ...).
 * @property {string} [openaiCompatModel] - Model string for the openai-compat backend.
 */
import { apiUrl, apiHost } from './apiBase.ts';

/** @type {RuntimeConfig | null} */
let cfg = null;

/** localStorage key for the last-good /config snapshot. Lets the app boot
 *  from cache when the backend is unreachable (CAP local-asset shell), so
 *  the user can still interact locally while deciding whether to reconnect
 *  or re-point at a new host. */
const CONFIG_CACHE_KEY = 'parley_config_cache'; // migrated from parley_config_cache

/** Optional hook fired when the live /config fetch fails. Lets the shell
 *  surface a reconnect affordance without config.ts importing UI code. */
let unreachableHandler: ((err: Error) => void) | null = null;
export function onConfigUnreachable(fn: (err: Error) => void) {
  unreachableHandler = fn;
}

function readCachedConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

/** Fired when a background refresh brings a config that differs from the
 *  one the app booted with, so boot-time appliers (skinning, capabilities)
 *  can run again. Everything else reads through the getters below and sees
 *  the new values on its next read. */
let changedHandler: ((next: any) => void) | null = null;
export function onConfigChanged(fn: (next: any) => void) {
  changedHandler = fn;
}

async function fetchConfig(): Promise<any> {
  const { fetchWithTimeout } = await import('./util/fetchWithTimeout.ts');
  // 8s — /config is a file read on the server, should return instantly.
  // Longer stalls mean the gateway isn't running; better to bail fast.
  const r = await fetchWithTimeout(apiUrl('/config'), { timeoutMs: 8_000 });
  const next = await r.json();
  try { localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(next)); } catch { /* private mode etc */ }
  return next;
}

/** In flight background refresh, for tests and for callers that want the
 *  authoritative answer (none at boot). */
let refreshing: Promise<void> | null = null;
export function configRefreshed(): Promise<void> { return refreshing ?? Promise.resolve(); }

/**
 * Load runtime config — CACHE-FIRST. With a snapshot from an earlier launch
 * the app boots from it at once and the network answer replaces it in the
 * background; only the first launch ever (no snapshot) waits for the network.
 *
 * It used to be network-first with the cache as the failure fallback, and it
 * was the one await in boot that waited on the network: nothing after it —
 * the transcript, the sidebar, the New chat button — was wired until /config
 * answered. On a phone just pulled out of a pocket that is the radio and the
 * tailnet coming back: seconds with the app on screen and inert (field
 * 2026-12-05; rig: /config delayed 3 s → app dead for 3 s, every other
 * request delayed 3 s → no delay at all).
 *
 * A refresh that fails keeps the snapshot and fires `onConfigUnreachable`
 * (the shell's reconnect prompt), as the blocking fetch did.
 */
export async function loadConfig() {
  const cached = readCachedConfig();
  if (!cached) {
    // Truly cold (first launch): nothing to boot from — throws if offline.
    cfg = await fetchConfig();
    return cfg;
  }
  cfg = cached;
  const bootedWith = JSON.stringify(cached);
  refreshing = fetchConfig().then((next) => {
    cfg = next;
    if (JSON.stringify(next) !== bootedWith) {
      try { changedHandler?.(next); } catch { /* an applier's own problem */ }
    }
  }).catch((err) => {
    try { unreachableHandler?.(err instanceof Error ? err : new Error(String(err))); } catch { /* noop */ }
  });
  return cfg;
}

export function getConfig() {
  if (!cfg) throw new Error('config not loaded — call loadConfig() first');
  return cfg;
}

/** The loaded config, or the last cached one when nothing is loaded yet
 *  (boot runs settings.load() before loadConfig(); capability gates use
 *  this so they work from the second boot on). null on a cold first boot. */
export function peekConfig(): any | null {
  return cfg ?? readCachedConfig();
}

/** Test seam: set the loaded config without a network. */
export function __setForTest(next: any) { cfg = next; }

/** Gateway WS URL derived from the API host (the remote host in the CAP
 *  local-asset shell; the page hostname in a browser PWA). */
export function gwWsUrl() {
  return `wss://${apiHost()}:18789/ws`;
}

// Settings imports UI modules that already depend on config. Bind the
// live settings object once without introducing a module initialization cycle.
let profile: { agentName: string } | undefined;
export function bindAgentProfile(settings: { agentName: string }) { profile = settings; }

/** Agent's display name (shown in bubble speaker, MediaSession metadata,
 *  and used to strip the matching [bracket] prefix the agent emits). Falls
 *  back to a generic label when config isn't loaded yet. */
export function getAgentLabel() {
  return profile?.agentName?.trim() || agentRoleLabel();
}

/** Fixed role for call controls and system messages, independent of chat identity. */
export function agentRoleLabel() {
  return 'Agent';
}

/** App name (title bar, MediaSession app name, browser tab title). */
export function getAppName() {
  return cfg?.appName || 'Parley';
}

/** Header tagline shown beneath the app name. */
export function getAppSubtitle() {
  return cfg?.appSubtitle || 'Agent Portal';
}

/** Optional theme primary color. Empty string = don't override stylesheet. */
export function getThemePrimary() {
  return cfg?.themePrimary || '';
}

export function applyAgentLabel() {
  const replies = document.querySelector('label[for="set-push-kind-agent_reply"]');
  if (replies) replies.textContent = getAgentLabel() + ' replies';
}

/** Apply skinning config to the DOM — brand text, document title, info
 *  panel heading, and the --primary CSS variable. Called once on boot
 *  after loadConfig() resolves. Everything user-visible that embeds the
 *  app name should flow through here so deployments with a different
 *  PARLEY_APP_NAME rebrand end-to-end. */
export function applySkinning() {
  const name = getAppName();
  const subtitle = getAppSubtitle();

  document.title = name;
  applyAgentLabel();

  // Wordmark: mark-as-icon + full name, for every branding. The old
  // glyph-as-first-letter split ("[S]idekick" → "[P]arley") died with
  // the full-size mark (2026-08-26) — it isn't a letterform, so there
  // is no letter to pose as and no fork-renaming edge case left.
  const wmRest = document.querySelector('.header .wm-rest');
  if (wmRest) wmRest.textContent = name;
  const subtitleEl = document.querySelector('.header .subtitle');
  if (subtitleEl) subtitleEl.textContent = subtitle;

  // Info panel / sidebar labels that reference the app by name.
  const infoH2 = document.querySelector('#info-panel h2');
  if (infoH2) infoH2.textContent = name;
  const sbInfo = document.getElementById('sb-info');
  if (sbInfo) {
    sbInfo.title = `About ${name}`;
    const label = sbInfo.querySelector('.sb-menu-label');
    if (label) label.textContent = `About ${name}`;
  }

  const primary = getThemePrimary();
  if (primary) document.documentElement.style.setProperty('--primary', primary);
}
