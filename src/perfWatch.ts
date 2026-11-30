/**
 * @fileoverview Responsiveness watch: records the moments the page was
 * slow to answer the user, on the user's own machine, and says why.
 *
 * Field 2026-11-29: "keyboard latency even when the agent isn't talking"
 * and "the first three scroll-ups snap back". A freshly loaded tab was
 * healthy in every condition a rig could build (any history length, 80
 * chat switches, reconnects, a week's worth of sends: ~3 ms of work per
 * key, 0.2% idle), so whatever slows a real tab lives in something only
 * the real tab has — its age, its other tabs, an extension, real content.
 * This watch is how that gets named instead of guessed.
 *
 * Always on, and cheap by construction: three PerformanceObservers that
 * the browser only calls when something was ALREADY slow, plus counters.
 *
 *   long-frame   a frame that took ≥ LONG_FRAME_MS (Long Animation Frames
 *                API, Chromium). Carries the scripts that ran in it — file,
 *                function, how it was invoked, time, forced layout — so
 *                "which code" is in the record. A long frame with little
 *                script time attributed is the signature of work OUTSIDE
 *                this page: another tab sharing the process, an
 *                extension, GC.
 *   slow-input   a key / pointer event that took ≥ SLOW_INPUT_MS to reach
 *                the next paint (Event Timing API), split into time spent
 *                WAITING for the main thread and time in handlers.
 *   scroll-yank  a programmatic scroll that moved the transcript toward
 *                the bottom while the reader had scrolled up (reported by
 *                chat.ts with the writer's call stack).
 *
 * Every record carries context (rows rendered, DOM size, envelopes per
 * second by type, composer length, tab age, whether the tab was hidden,
 * how many other Parley tabs of this origin are alive, JS heap) so "was
 * the agent talking?" and "how big was the page?" are answered in the
 * record. Batches go to the debug relay (/api/debug/logs, sid `perf-…`),
 * i.e. a file on the server; nothing is shown to the user.
 */
import { diag } from './util/log.ts';

export const LONG_FRAME_MS = 120;
export const SLOW_INPUT_MS = 104;      // Event Timing rounds to 8 ms
const MAX_INCIDENTS_PER_LOAD = 400;
const FLUSH_MS = 15_000;
const ENVELOPE_WINDOW_MS = 5_000;

type Context = () => Record<string, unknown>;
let contextFn: Context = () => ({});
let installed = false;
const tabId = Math.random().toString(36).slice(2, 8);
const pending: string[] = [];
let recorded = 0;
let dropped = 0;
let frames50 = 0;                       // every LoAF (≥ 50 ms), for the summary line
const envelopes: Array<{ t: number; type: string }> = [];
const peers = new Map<string, number>();

/** Count an inbound server envelope (called from the stream handler). */
export function noteEnvelope(type: string): void {
  const now = performance.now();
  envelopes.push({ t: now, type });
  while (envelopes.length && now - envelopes[0].t > ENVELOPE_WINDOW_MS) envelopes.shift();
}

function envelopeRates(): Record<string, number> {
  const now = performance.now();
  const out: Record<string, number> = {};
  for (const e of envelopes) if (now - e.t <= ENVELOPE_WINDOW_MS) out[e.type] = (out[e.type] || 0) + 1;
  return out;
}

/** Trim a script URL to something readable and stable across builds:
 *  "chat.ts" for build/chat.<hash>.mjs, "ext:<id>/<file>" for an
 *  extension's content script, host + file for anything else. */
export function scriptLabel(url: string): string {
  if (!url) return '(inline/unknown)';
  const ext = /^(?:chrome|moz|safari-web)-extension:\/\/([^/]+)\/(.*)$/.exec(url);
  if (ext) return `ext:${ext[1].slice(0, 12)}/${ext[2].split('/').pop()?.split('?')[0] ?? ''}`;
  try {
    const u = new URL(url, location.href);
    const file = (u.pathname.split('/').pop() || '').replace(/\.[0-9a-f]{8,}\.mjs$/, '.ts');
    return u.origin === location.origin ? file : `${u.host}/${file}`;
  } catch { return url.slice(0, 60); }
}

/** When the window last resized, gained or lost focus, became visible, or
 *  the machine woke (a 1 s timer that fired more than 5 s late). A frame
 *  of seconds with no script in it is the browser re-rendering the whole
 *  document; these say what asked for it. */
const windowEvents: Record<string, number> = {};
function noteWindowEvent(name: string): void { windowEvents[name] = Date.now(); }
function recentWindowEvents(now: number): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const [k, at] of Object.entries(windowEvents)) if (now - at < 30_000) out[k] = now - at;
  return Object.keys(out).length ? out : undefined;
}
function watchWindowEvents(): void {
  window.addEventListener('resize', () => noteWindowEvent('resize'), { passive: true });
  window.addEventListener('focus', () => noteWindowEvent('focus'));
  window.addEventListener('blur', () => noteWindowEvent('blur'));
  document.addEventListener('visibilitychange', () => noteWindowEvent(document.hidden ? 'hidden' : 'visible'));
  try { window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => noteWindowEvent('colorScheme')); } catch { /* old engines */ }
  let dpr = devicePixelRatio;
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    if (now - last > 6000) noteWindowEvent('wake');
    last = now;
    if (devicePixelRatio !== dpr) { dpr = devicePixelRatio; noteWindowEvent('screenChange'); }
  }, 1000);
}

function baseContext(): Record<string, unknown> {
  const now = Date.now();
  let ctx: Record<string, unknown> = {};
  try { ctx = contextFn() || {}; } catch { /* context is best effort */ }
  const mem = (performance as any).memory;
  return {
    ...ctx,
    hidden: document.hidden,
    tabAgeMin: Math.round(performance.now() / 60_000),
    domNodes: document.getElementsByTagName('*').length,
    envelopes5s: envelopeRates(),
    peers: [...peers.values()].filter((seen) => now - seen < 70_000).length,
    heapMB: mem ? Math.round(mem.usedJSHeapSize / 1e6) : undefined,
    view: `${innerWidth}x${innerHeight}@${devicePixelRatio}`,
    loadedAt: new Date(performance.timeOrigin).toISOString().slice(0, 19) + 'Z',
    windowFocused: document.hasFocus(),
    windowEventsMsAgo: recentWindowEvents(now),
  };
}

/** Record one incident. Exposed so chat.ts can report a scroll yank. */
export function reportIncident(kind: string, data: Record<string, unknown>): void {
  if (recorded >= MAX_INCIDENTS_PER_LOAD) { dropped++; return; }
  recorded++;
  const rec = { kind, at: new Date().toISOString(), tab: tabId, ...data, ctx: baseContext() };
  pending.push(JSON.stringify(rec) + '\n');
  ((window as any).__parleyPerf ??= []).push(rec);
  diag(`[perf] ${kind} ${JSON.stringify(data).slice(0, 300)}`);
}

function flush(useBeacon = false): void {
  if (!pending.length) return;
  const day = new Date().toISOString().slice(0, 10);
  const lines = pending.splice(0, pending.length);
  if (dropped || frames50) lines.push(JSON.stringify({ kind: 'summary', at: new Date().toISOString(), tab: tabId, frames50, recorded, dropped }) + '\n');
  const body = JSON.stringify({ sid: `perf-${day}-${tabId}`, lines });
  try {
    if (useBeacon && navigator.sendBeacon) { navigator.sendBeacon('/api/debug/logs', new Blob([body], { type: 'application/json' })); return; }
    void fetch('/api/debug/logs', { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: body.length < 60_000 }).catch(() => { /* best effort */ });
  } catch { /* best effort */ }
}

export function installPerfWatch(opts: { context?: Context } = {}): void {
  if (installed || typeof window === 'undefined' || typeof PerformanceObserver === 'undefined') return;
  installed = true;
  if (opts.context) contextFn = opts.context;
  watchWindowEvents();
  const supported = (PerformanceObserver as any).supportedEntryTypes as string[] | undefined;

  if (supported?.includes('long-animation-frame')) {
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as any[]) {
          frames50++;
          if (e.duration < LONG_FRAME_MS) continue;
          const scripts = ((e.scripts || []) as any[])
            .map((s) => ({
              src: scriptLabel(s.sourceURL || ''), fn: s.sourceFunctionName || '', via: s.invoker || s.invokerType || '',
              ms: Math.round(s.duration), forcedLayoutMs: Math.round(s.forcedStyleAndLayoutDuration || 0),
            }))
            .sort((a, b) => b.ms - a.ms);
          const scriptMs = scripts.reduce((sum, s) => sum + s.ms, 0);
          reportIncident('long-frame', {
            ms: Math.round(e.duration), blockingMs: Math.round(e.blockingDuration || 0),
            scriptMs, unattributedMs: Math.max(0, Math.round(e.duration) - scriptMs),
            renderMs: e.renderStart ? Math.round(e.startTime + e.duration - e.renderStart) : undefined,
            scripts: scripts.slice(0, 4),
          });
        }
      }).observe({ type: 'long-animation-frame', buffered: true } as any);
    } catch { /* API shape differs — skip */ }
  }

  if (supported?.includes('event')) {
    const WATCHED = new Set(['keydown', 'keypress', 'beforeinput', 'input', 'pointerdown', 'pointerup', 'click', 'mousedown']);
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as any[]) {
          if (!WATCHED.has(e.name) || e.duration < SLOW_INPUT_MS) continue;
          const t = e.target as Element | null;
          reportIncident('slow-input', {
            event: e.name, ms: Math.round(e.duration),
            waitedMs: Math.round(e.processingStart - e.startTime),
            handlersMs: Math.round(e.processingEnd - e.processingStart),
            target: t ? (t.id ? `#${t.id}` : t.tagName?.toLowerCase()) : '?',
          });
        }
      }).observe({ type: 'event', durationThreshold: SLOW_INPUT_MS, buffered: true } as any);
    } catch { /* skip */ }
  }

  // How many other Parley tabs of this origin are alive. Tabs of one site
  // can share a renderer process, i.e. ONE main thread; a second tab
  // rendering a streaming reply then delays typing in this one.
  try {
    const bc = new BroadcastChannel('parley-perf');
    bc.onmessage = (ev) => {
      const m = ev.data || {};
      if (!m.tab || m.tab === tabId) return;
      peers.set(m.tab, Date.now());
      if (m.hello) bc.postMessage({ tab: tabId });
    };
    bc.postMessage({ tab: tabId, hello: true });
    setInterval(() => bc.postMessage({ tab: tabId }), 30_000);
  } catch { /* no BroadcastChannel */ }

  setInterval(() => flush(false), FLUSH_MS);
  // Flush on demand: from the console when chasing something, and from smokes.
  (window as any).__parleyPerfFlush = () => flush(false);
  window.addEventListener('pagehide', () => flush(true));
}

/** Test seam. */
export function _resetForTests(): void { pending.length = 0; recorded = 0; dropped = 0; frames50 = 0; envelopes.length = 0; }
