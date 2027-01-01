// Mock backend for parley PWA smoke scenarios.
//
// Intercepts /api/parley/* via Playwright page.route() and serves
// scripted responses. No real hermes/LLM/Deepgram calls.
//
// Use:
//   import { installMockBackend } from './mock-backend.mjs';
//   const mock = await installMockBackend(page);
//   // mock.addChat(chat_id, {title, messages, lastActiveAt})
//   // mock.simulateReply(chat_id, text)         — push a reply via the
//   //                                              persistent stream
//   // ...
//   await mock.close();   // tears down the in-process SSE server
//
// /api/parley/stream is served by a real in-process http.Server on
// an ephemeral 127.0.0.1 port (mirrors the proxy-test harness pattern
// at proxy/parley/__tests__/proxy-harness.ts).
// Playwright forwards the PWA's /api/parley/stream request to that
// local server via `route.continue({ url })`, so the EventSource sees
// a single long-lived connection — `pushReply` / `pushSessionChanged`
// land within milliseconds instead of having to wait for the
// `retry: 200` reconnect cycle that `route.fulfill` was forced into.
//
// Other endpoints (sessions list, messages, config, keyterms) stay as
// `route.fulfill` — they're one-shot HTTP, no streaming need.
//
// Scenarios that exercise the LLM logic itself (tool-turn, etc.)
// should use the real backend via export const BACKEND = 'real'.
// Drawer / UX / persistence tests don't care about LLM behavior and
// run fine against the mock — orders of magnitude faster.

import { createHash } from 'node:crypto';
import * as http from 'node:http';

/** @typedef {{
 *    chatId: string,
 *    title: string,
 *    messages: Array<{role: string, content: string, timestamp?: number}>,
 *    lastActiveAt: number,
 *  }} MockChat
 */

export async function installMockBackend(page) {
  // Artifact card rows, kept the way the plugin keeps them: one row per
  // card id, in time order among the chat's messages.
  const dropArtifactRow = (chatId, artifactId) => {
    const chat = chats.get(chatId);
    if (chat) chat.messages = chat.messages.filter((m) => m.parley_id !== artifactId);
  };
  const mirrorArtifactRow = (chatId, artifactId, create, artifact, atMs) => {
    const chat = chats.get(chatId);
    if (!chat) return;
    const row = chat.messages.find((m) => m.parley_id === artifactId);
    if (row) { row.artifact = { ...row.artifact, ...artifact }; return; }
    if (!create) return;
    const ts = atMs / 1000;
    const fresh = { role: 'notification', kind: 'artifact', parley_id: artifactId, content: `📄 **${artifact.title}**`, timestamp: ts, artifact };
    let at = chat.messages.length;
    while (at > 0 && (chat.messages[at - 1].timestamp ?? 0) > ts) at--;
    chat.messages.splice(at, 0, fresh);
  };
  const chats = new Map();          // chat_id → MockChat
  /** Background work per chat (the plugin's `background` envelope units),
   *  mirrored onto the sessions list as `background` for late joiners.
   *  Set by mock.setBackground / any pushed `background` envelope. */
  const backgroundByChat = new Map();
  /** chat ids POSTed to /api/parley/background/stop, in order. */
  const backgroundStops = [];
  /** Mirrors the real proxy's inflight cache. Tests opt in via
   *  setInflight(chatId, [...]) to simulate a chat with envelopes
   *  not yet persisted in state.db (e.g. an in-flight turn). The
   *  history-fetch handler appends these as the `inflight` field. */
  const inflightByChat = new Map();
  /** Server-authoritative live-turn flag per chat (items `turnActive`).
   *  Unset → inferred: true while the mock owes an auto-reply or has
   *  inflight for the chat, else false. Tests force it with
   *  mock.setTurnActive(chatId, bool|null). */
  const turnActiveByChat = new Map();
  /** Chats with a turn the mock considers running: opened by POST
   *  /messages, closed when the mock broadcasts that chat's reply_final
   *  (auto-reply, streamReply, pushReply, or a test's pushEnvelope).
   *  Mirrors the plugin's `_turn_queues` lifecycle. */
  const openTurns = new Set();
  /** Opt-in (mock.setTurnLifecycle(true)): behave like the hermes plugin
   *  that brackets turns with turn_start/turn_end from its processing
   *  hooks. The auto-reply emits the pair; items pages carry
   *  turnLifecycle + turnAcks; turnActive = a bracketed turn is open.
   *  Off by default so the inference path (openclaw / claude-code
   *  backends) keeps its coverage. */
  let turnLifecycle = false;
  const lifecycleTurns = new Map();   // chat_id → Set<turn_id>
  const acksByChat = new Map();       // chat_id → { umid: ack }
  const turnActiveFor = (chatId) => {
    if (turnActiveByChat.has(chatId)) return turnActiveByChat.get(chatId);
    if (turnLifecycle) return (lifecycleTurns.get(chatId)?.size || 0) > 0;
    return openTurns.has(chatId) || (inflightByChat.get(chatId) || []).length > 0;
  };
  const lifecycleFields = (chatId) => (turnLifecycle
    ? { turnLifecycle: true, turnAcks: { ...(acksByChat.get(chatId) || {}) } } : {});
  /** When true (default), POST /api/parley/messages auto-emits a
   *  reply via SSE 50ms later. Tests that want to drive envelopes
   *  manually (e.g. assert the thinking-dots label transitions
   *  across typing → tool_call → canvas.show) call
   *  mock.setAutoReplyEnabled(false) to suppress the auto-reply
   *  and push their own envelopes via pushEnvelope. */
  let autoReplyEnabled = true;
  let replier = null;
  // When true, POST /messages skips the user_message envelope echo.
  // Used by smokes that need to assert the PWA's optimistic user-
  // bubble path renders WITHOUT relying on a server-side echo.
  let suppressUserMessageBroadcast = false;
  /** Mirror hermes-core's post-turn persistence semantics. When true,
   *  the sessions list endpoint suppresses `first_user_message` for
   *  chats that have no assistant message yet — i.e. mid-turn, hermes
   *  hasn't fired `append_to_transcript` and the server-side state.db
   *  is empty for that chat. Tests that exercise the in-flight window
   *  (drawer snippets, mid-turn switch-away) flip this to `true`. The
   *  default `false` matches the legacy mock behavior most tests rely
   *  on (persistence is instant at POST time, which is wrong vs prod
   *  but convenient for non-timing tests). */
  let postTurnPersistence = false;
  /** Opt-in tool-row durability (2026-08-14). Real hermes persists a
   *  turn's tool_call / tool_result rows into state.db, so the
   *  post-final durable refresh carries them and the projection
   *  rebuilds the activity row from DURABLE after the inflight
   *  envelopes drain. The mock's pushEnvelope only broadcast tool
   *  envelopes (never persisted them), so post-final refresh returned
   *  a durable with the reply but NO tools → the activity row lost its
   *  only source and vanished (tool-progress-not-bubbles flake, ~3/8;
   *  NOT a production bug — prod durable carries the tools). Off by
   *  default so the 7 other tool_call-pushing smokes are unaffected;
   *  tool-progress-not-bubbles flips it on. Shape matches what
   *  tool-list-collapse-default seeds (proven to project → activityRow):
   *  an assistant row carrying tool_calls + a role:'tool' result row. */
  let persistToolRows = false;
  let toolPersistSeq = 0;
  /** Optional cap on the `limit` param the /messages endpoint honors,
   *  applied to the FIRST page only (requests without `?before=`).
   *  Used by load-earlier-history.mjs to force pagination in a small
   *  fixture without seeding 200+ messages. null = honor whatever the
   *  PWA sends. */
  let historyFirstPageLimit = null;
  const messageDelays = new Map();  // chat_id -> artificial /messages delay in ms
  // Tool-output preview cap on /messages pages (proxy parity). Rows cut on
  // a page are recorded so smokes can assert the page really was light.
  let toolPreviewChars = 2048;
  const truncatedServed = [];
  const fullRowFetches = [];
  /** SSE-disconnect simulation (offline-first smokes). While true:
   *   - /api/parley/stream is answered with a 503 → the PWA's
   *     EventSource HARD-fails (readyState CLOSED, no native retry) →
   *     proxyClient flips connected=false, exactly the spotty-mobile
   *     shape the field bug reproduced (isConnected() gate class).
   *   - live SSE subscribers are killed so the drop is immediate.
   *   - POST /messages and the sessions/history GETs are aborted at the
   *     network layer (fetch rejects with a TypeError) — the offline
   *     shape, distinct from an answered HTTP error.
   *  Recovery: setStreamOutage(false) then have the page dispatch a
   *  window 'online' event — the closed EventSource never retries on
   *  its own; the OS-lifecycle handler calls forceReconnect (mirrors
   *  real mobile foreground/online behavior). */
  let streamOutage = false;
  // Stream-ONLY outage: /stream 503s while every other endpoint keeps
  // answering — the one-bar-of-5G shape (HTTP works, SSE cannot open).
  let streamOnlyOutage = false;
  let sessionsFailStatus = 0;
  let sessionsDelayMs = 0;      // artificial /sessions list latency
  // /search controls: per-query artificial latency (substring key →
  // ms; longest matching key wins), a forced HTTP failure, and a log
  // of every query the PWA sent (out-of-order tests assert on it).
  const searchDelays = new Map();
  let searchFailStatus = 0;
  const searchQueries = [];
  /** Artificial latency before the SSE stream response is forwarded.
   *  The PWA gates its whole boot LANDING (last-viewed restore +
   *  most-recent fallback, main.ts onStatus) on the EventSource
   *  opening, while the drawer renders from the (undelayed) sessions
   *  list long before that. Holding the stream open-handshake is
   *  therefore the only way to reproduce the field window in which the
   *  user taps a row BEFORE boot has begun its switch — the
   *  2026-09-06 mis-send (docs/UX_DETERMINISM_PLAN.md §1). */
  let streamConnectDelayMs = 0;
  const messageFailStatus = new Map();
  const messageFailOnce = new Map();
  /** Active SSE responses (real http.ServerResponse objects). */
  const streamSubs = new Set();
  let envelopeId = 0;
  // Replay ring — so a freshly-connecting PWA tab (or a Last-Event-Id
  // resume after a temporary disconnect) sees recent envelopes.
  const recent = [];
  // Highest id CAP-evicted from the ring (proxy parity: stream.ts evictedThroughId).
  let evictedThroughId = 0;
  // Stream REFUSED (connection refused / reset, no HTTP answer): the
  // EventSource stays in its native CONNECTING retry loop — the shape of
  // a process that is down, as opposed to streamOnlyOutage's answered 503.
  let streamRefused = false;
  // Process identity advertised on every subscribe (proxy parity: stream.ts
  // `hello` frame); restartStreamServer() mints a new one.
  let bootSeq = 1;
  // Message ids come from the envelope counter; a restart that resets the
  // counter must not re-mint ids of messages that already exist (real
  // message ids are unique across restarts), so ids after a reset carry
  // the boot sequence. Empty until the first reset: existing smokes'
  // ids are unchanged.
  let idsWereReset = false;
  const idEpochTag = () => (idsWereReset ? `-b${bootSeq}` : '');

  const broadcast = (env) => {
    // Keep the mock's notion of "a turn is running" consistent with what
    // it streams, the way the real plugin's _turn_queues is: live-turn
    // envelopes imply an open turn; a turn-ending final / done closes it.
    if (env && env.chat_id) {
      const t = env.type;
      if (t === 'typing' || t === 'reply_delta' || t === 'tool_call' || t === 'tool_result' || t === 'user_message'
          || (t === 'status' && env.state !== 'done')) openTurns.add(env.chat_id);
      else if ((t === 'reply_final' && !env.interim) || (t === 'status' && env.state === 'done') || t === 'error') openTurns.delete(env.chat_id);
      if (t === 'turn_start' || t === 'turn_end') {
        const turns = lifecycleTurns.get(env.chat_id) || new Set();
        lifecycleTurns.set(env.chat_id, turns);
        if (t === 'turn_start') turns.add(env.turn_id); else turns.delete(env.turn_id);
        if (env.user_message_id) {
          const acks = acksByChat.get(env.chat_id) || {};
          acks[env.user_message_id] = t === 'turn_start' ? 'processing' : (env.outcome || 'success');
          acksByChat.set(env.chat_id, acks);
        }
      }
    }
    envelopeId++;
    const id = envelopeId;
    // As the proxy: live-only types (background) never take a ring slot.
    if (!(env && env.type === 'background')) {
      recent.push({ id, env });
      if (recent.length > 128) { const d = recent.shift(); if (d) evictedThroughId = d.id; }
    }
    const frame = `id: ${id}\nevent: ${env.type}\ndata: ${JSON.stringify(env)}\n\n`;
    for (const sub of streamSubs) {
      try { sub.write(frame); }
      catch {}
    }
  };

  // Real in-process http.Server hosting /api/parley/stream as a
  // proper persistent SSE endpoint. Playwright redirects the PWA's
  // request here via route.continue({ url }) below.
  const sseServer = http.createServer((req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    // Read Last-Event-Id from header OR ?lastEventId= (Playwright may
    // strip non-allowlisted request headers when forwarding).
    const headerId = req.headers['last-event-id'];
    const url = new URL(req.url || '/', 'http://x');
    const queryId = url.searchParams.get('lastEventId');
    const cursor = headerId
      ? Number.parseInt(String(headerId), 10)
      : queryId
      ? Number.parseInt(queryId, 10)
      : -1;

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
      'connection': 'keep-alive',
    });
    // Tiny retry hint so a connection drop reconnects fast (the real
    // proxy uses 5000ms; tests want sub-second).
    res.write('retry: 200\n\n');
    res.write(`event: hello\ndata: ${JSON.stringify({ boot_id: `mock-boot-${bootSeq}` })}\n\n`);
    // Proxy parity (stream.ts, #204): a cursor older than the ring or from
    // a previous server life (beyond our counter) cannot be replayed.
    if (cursor >= 0 && (cursor < evictedThroughId || cursor > envelopeId)) {
      res.write(`event: replay_gap\ndata: ${JSON.stringify({ cursor, oldest: evictedThroughId + 1, last: envelopeId })}\n\n`);
    }
    // Replay anything since the cursor.
    for (const entry of recent) {
      if (entry.id <= cursor) continue;
      const replayEnv = { ...entry.env, _replay: true };
      res.write(`id: ${entry.id}\nevent: ${entry.env.type}\ndata: ${JSON.stringify(replayEnv)}\n\n`);
    }
    streamSubs.add(res);
    const drop = () => { streamSubs.delete(res); };
    req.on('close', drop);
    res.on('close', drop);
  });
  // Track open sockets so `close()` can hang up immediately rather
  // than waiting for the OS keep-alive timeout to drain.
  const openSockets = new Set();
  sseServer.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve, reject) => {
    sseServer.once('error', reject);
    sseServer.listen(0, '127.0.0.1', () => resolve());
  });
  const sseAddr = sseServer.address();
  const ssePort = typeof sseAddr === 'object' && sseAddr ? sseAddr.port : 0;
  const sseUrl = `http://127.0.0.1:${ssePort}/stream`;

  // GET /api/parley/sessions — canned list from the in-memory map.
  await page.route('**/api/parley/sessions*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has('meeting_count_for')) return route.fulfill({ json: { meeting_count: 0 } });
    if (url.pathname.endsWith('/messages')) {
      // Per-chat history endpoint — handled by the next route.
      return route.fallback();
    }
    if (route.request().method() !== 'GET') return route.fallback();
    if (streamOutage) return route.abort('connectionfailed');
    if (sessionsDelayMs > 0) {
      await new Promise((r) => setTimeout(r, sessionsDelayMs));
    }
    if (sessionsFailStatus > 0) {
      await route.fulfill({
        status: sessionsFailStatus,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'mock sessions failure' }),
      });
      return;
    }
    const sessions = Array.from(chats.values()).map(c => {
      // Mirror the proxy's first_user_message derivation: pick the
      // first role='user' message and truncate to 80 chars. Lets the
      // drawer fall back to a snippet when title is still empty.
      //
      // Post-turn persistence mode (real hermes behavior): suppress
      // first_user_message until at least one assistant message has
      // landed — production hermes' append_to_transcript fires AFTER
      // agent_result is computed, so during the in-flight window the
      // server-side state.db has nothing for this chat. Tests that
      // verify drawer behavior during in-flight turns set
      // mock.setPostTurnPersistence(true).
      const hasAssistantReply = c.messages.some(m => m.role === 'assistant');
      const firstUser = c.messages.find(m => m.role === 'user');
      const visiblePostTurn = !postTurnPersistence || hasAssistantReply;
      const firstUserMessage = firstUser && visiblePostTurn
        ? String(firstUser.content || '').slice(0, 80)
        : null;
      // message_count is also gated: real hermes' append_to_transcript
      // fires post-turn, so /v1/gateway/conversations returns 0 until
      // reply_final lands. Both `first_user_message` AND `message_count`
      // need the same gate or the PWA's cleanup heuristic (messageCount
      // > 0 → "server knows", spare from cleanup) misbehaves only in
      // production, not in tests.
      const messageCount = visiblePostTurn ? c.messages.length : 0;
      return {
        chat_id: c.chatId,
        session_id: `mock-${c.chatId}`,
        source: c.source || 'parley',
        title: c.title,
        last_active_at: new Date(c.lastActiveAt).toISOString(),
        message_count: messageCount,
        created_at: new Date(c.lastActiveAt).toISOString(),
        first_user_message: firstUserMessage,
        session_ids: c.sessionIds || undefined,
        // The plugin's turn/tool split (parley_route_conversations.py) —
        // emitted only when a scenario sets it, so the default rows stay
        // the older-backend "N messages" shape.
        ...(typeof c.turnCount === 'number' ? { turn_count: c.turnCount } : {}),
        ...(typeof c.toolCount === 'number' ? { tool_count: c.toolCount } : {}),
        // As the plugin: each unit carries its age on the server clock.
        ...(backgroundByChat.get(c.chatId)?.length ? { background: backgroundByChat.get(c.chatId)
          .map((u) => ({ ...u, age_s: Math.max(0, Date.now() / 1000 - (u.started_at || Date.now() / 1000)) })) } : {}),
        // The plugin's turn_active (lifecycle backends): which chats run a turn.
        ...(turnLifecycle ? { turn_active: turnActiveFor(c.chatId) } : {}),
      };
    });
    sessions.sort((a, b) => (b.last_active_at || '').localeCompare(a.last_active_at || ''));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ sessions }),
    });
  });

  // GET /api/parley/search?q=&limit= — the backend-agnostic search
  // contract (proxy/parley/search.ts → SearchResult). Mirrors the
  // hermes plugin's rules over the in-memory chats: sessions match on
  // the VISIBLE name (title, else first user message) with highlight
  // ranges; hits are user/assistant messages whose text contains every
  // term, excerpted, capped per chat with `more_in_session`.
  await page.route('**/api/parley/search*', async (route) => {
    const url = new URL(route.request().url());
    const q = (url.searchParams.get('q') || '').trim();
    searchQueries.push(q);
    let delay = 0;
    let bestKey = -1;
    for (const [key, ms] of searchDelays) {
      if (q.toLowerCase().includes(key.toLowerCase()) && key.length > bestKey) { bestKey = key.length; delay = ms; }
    }
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    if (searchFailStatus > 0) {
      await route.fulfill({ status: searchFailStatus, contentType: 'application/json', body: JSON.stringify({ error: 'mock search failure' }) });
      return;
    }
    const limit = Math.max(1, Math.min(50, parseInt(url.searchParams.get('limit') || '20', 10) || 20));
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const ranges = (text) => {
      const folded = text.toLowerCase();
      const out = [];
      for (const t of terms) {
        const i = folded.indexOf(t);
        if (i < 0) return null;
        out.push([i, i + t.length]);
      }
      return out.sort((a, b) => a[0] - b[0]);
    };
    const sessions = [];
    const hits = [];
    if (terms.length) {
      const rows = Array.from(chats.values())
        .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
      for (const c of rows) {
        const firstUser = c.messages.find((m) => m.role === 'user');
        const name = (c.title || '').trim() || String(firstUser?.content || '').slice(0, 80);
        if (!name) continue;
        const r = ranges(name);
        if (!r) continue;
        sessions.push({
          id: c.chatId, source: c.source || 'parley', title: name,
          snippet: firstUser ? String(firstUser.content || '').slice(0, 80) : null,
          messageCount: c.messages.length,
          lastMessageAt: Math.floor((c.lastActiveAt || 0) / 1000),
          match: 'title', highlights: r,
        });
        if (sessions.length >= 20) break;
      }
      const shown = new Map();
      const firstIdx = new Map();
      for (const c of rows) {
        c.messages.forEach((m, idx) => {
          if (m.role !== 'user' && m.role !== 'assistant') return;
          if (typeof m.content !== 'string' || !m.content) return;
          const text = m.content.replace(/\s+/g, ' ').trim();
          const r = ranges(text);
          if (!r) return;
          const n = shown.get(c.chatId) || 0;
          if (n >= 3 || hits.length >= limit) {
            const fi = firstIdx.get(c.chatId);
            if (fi != null) hits[fi].more_in_session = (hits[fi].more_in_session || 0) + 1;
            return;
          }
          const start = Math.max(0, r[0][0] - 50);
          const end = Math.min(text.length, start + 160);
          const prefix = start > 0 ? '…' : '';
          const snippet = prefix + text.slice(start, end) + (end < text.length ? '…' : '');
          const shifted = r.filter(([a]) => a >= start && a < end).map(([a, b]) => [a - start + prefix.length, Math.min(b, end) - start + prefix.length]);
          shown.set(c.chatId, n + 1);
          if (!firstIdx.has(c.chatId)) firstIdx.set(c.chatId, hits.length);
          hits.push({
            session_id: c.chatId, message_id: m.parley_id || `mock-hit-${c.chatId}-${idx}`,
            role: m.role, snippet, highlights: shifted,
            timestamp: m.timestamp || Math.floor((c.lastActiveAt || 0) / 1000),
            session_title: (c.title || '').trim() || String(firstUser?.content || '').slice(0, 80),
            session_source: c.source || 'parley', more_in_session: 0,
          });
        });
      }
    }
    // Artifacts (proxy artifactSearch.ts, 2026-11-08): the doc_show
    // content cache, every term in title/path/content; title > path >
    // content, newest first within a tier; excerpt + highlights.
    const scope = url.searchParams.get('scope') || 'all';
    const artifacts = [];
    if (terms.length && (scope === 'all' || scope === 'artifacts')) {
      const tiers = [];
      for (const d of docCache.values()) {
        const titleR = ranges(d.title || '');
        const pathR = titleR ? null : ranges(d.path || '');
        const contentR = (titleR || pathR) ? null : ranges(String(d.content || ''));
        if (!titleR && !pathR && !contentR) continue;
        const content = String(d.content || '');
        const cr = ranges(content);
        let snippet = '', highlights = [];
        if (cr) {
          const start = Math.max(0, cr[0][0] - 50); const end = Math.min(content.length, start + 160);
          const prefix = start > 0 ? '…' : '';
          snippet = prefix + content.slice(start, end).replace(/\s+/g, ' ').replace(/(^|\s)#{1,6}\s+/g, '$1').trim() + (end < content.length ? '…' : '');
          highlights = ranges(snippet) || [];
        } else {
          snippet = (content.split('\n').find((l) => l.trim() && !/^#/.test(l.trim())) || '').trim().slice(0, 160);
        }
        tiers.push({ tier: titleR ? 0 : pathR ? 1 : 2, when: d.displayed_at || 0, hit: {
          id: d.id, title: d.title || 'Document', format: d.format || 'text',
          ...(d.path ? { path: d.path } : {}), ...(d.source ? { source: d.source } : {}),
          ...(d.capture_id ? { capture_id: d.capture_id } : {}), ...(d.chat_id ? { chat_id: d.chat_id } : {}),
          ...(d.displayed_at ? { displayed_at: d.displayed_at } : {}),
          match: titleR ? 'title' : pathR ? 'path' : 'content', snippet, highlights, title_highlights: titleR || [],
        } });
      }
      tiers.sort((a, b) => a.tier - b.tier || b.when - a.when);
      for (const t of tiers.slice(0, scope === 'artifacts' ? limit : Math.min(8, limit))) artifacts.push(t.hit);
    }
    const sessionsOut = scope === 'artifacts' || scope === 'messages' ? [] : sessions;
    const hitsOut = scope === 'artifacts' || scope === 'sessions' ? [] : hits;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sessions: sessionsOut, hits: hitsOut, artifacts }) });
  });

  // GET /api/parley/sessions/<chat_id>/messages — canned transcript.
  // Each message's `id` matches the SSE envelope `message_id` the
  // proxy emitted for that same content — mirrors the real proxy
  // (proxy/parley/history.ts maps `id: it.id` and upstream.ts
  // emits the same `it.id` as `message_id` on reply_delta /
  // reply_final). Tests rely on this alignment for cross-path dedup.
  // One row, full content — the page carries tool output as a preview.
  await page.route(/\/api\/parley\/sessions\/[^/]+\/messages\/[^/?]+(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const url = new URL(route.request().url());
    const mm = url.pathname.match(/\/sessions\/([^/]+)\/messages\/([^/]+)$/);
    const chatId = mm ? decodeURIComponent(mm[1]) : '';
    const rowId = mm ? decodeURIComponent(mm[2]) : '';
    const chat = chats.get(chatId);
    const idx = chat ? chat.messages.findIndex((m, i) => String(m.message_id != null ? m.message_id : 1000 + i) === rowId) : -1;
    fullRowFetches.push({ chatId, rowId });
    if (idx < 0) {
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) });
      return;
    }
    const m = chat.messages[idx];
    const body = { id: m.message_id != null ? m.message_id : 1000 + idx, role: m.role, content: m.content,
      timestamp: m.timestamp != null ? m.timestamp : (chat.lastActiveAt / 1000),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}), ...(m.tool_name ? { toolName: m.tool_name } : {}) };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });

  await page.route(/.*\/api\/parley\/sessions\/[^/]+\/messages/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    // /messages/<row> belongs to the single-row route registered above
    // (Playwright matches the LAST registered route first).
    if (/\/messages\/[^/?]+$/.test(new URL(route.request().url()).pathname)) return route.fallback();
    if (streamOutage) return route.abort('connectionfailed');
    const url = new URL(route.request().url());
    const m = url.pathname.match(/\/sessions\/([^/]+)\/messages/);
    const chatId = m ? decodeURIComponent(m[1]) : '';
    const chat = chats.get(chatId);
    let failStatus = messageFailStatus.get(chatId) || 0;
    // One-shot variant: fail the NEXT fetch only, then serve normally.
    // Models the transient failure that used to leave a permanently blank
    // transcript (Regression) so a smoke can prove the retry heals it.
    if (messageFailOnce.has(chatId)) {
      failStatus = messageFailOnce.get(chatId) || 503;
      messageFailOnce.delete(chatId);
    }
    if (failStatus > 0) {
      await route.fulfill({
        status: failStatus,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'mock messages failure' }),
      });
      return;
    }
    const delayMs = messageDelays.get(chatId) || 0;
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    // Honor ?limit + ?before for pagination — matches the real proxy's
    // contract (history.ts). Ids are integer-shape (chat-local i+1000
    // unless the test sets m.message_id) so the `before` cursor — which
    // the proxy validator forces to /^\d+$/ — actually works against
    // the mock. Pre-2026-05-11 the mock used string ids and ignored
    // the params; this broke load-earlier-history end-to-end coverage.
    let limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '200', 10)));
    const beforeRaw = url.searchParams.get('before');
    const before = beforeRaw && /^\d+$/.test(beforeRaw) ? parseInt(beforeRaw, 10) : null;
    // `around=<parley_id|integer id>` — one-shot deep-drill BOUNDED
    // window. Mirrors the plugin (list_messages_around_for_chat_with_
    // state_db_source): a slice CENTERED on the target (context above +
    // below), capped at ~limit rows — payload is O(limit), independent of
    // how deep the target sits. targetFound=false (empty list) when the
    // target is missing.
    const aroundRaw = url.searchParams.get('around');
    const around = aroundRaw && /^[A-Za-z0-9._:-]{1,128}$/.test(aroundRaw) ? aroundRaw : null;
    // `after=<integer id>` — load-newer page (symmetric to `before`).
    // Walks a floating deep `around` window forward toward the live tail.
    const afterRaw = url.searchParams.get('after');
    const after = afterRaw && /^\d+$/.test(afterRaw) ? parseInt(afterRaw, 10) : null;
    // Test-controlled cap on the first page (no `before`) so smokes
    // can force pagination with a small fixture (see
    // load-earlier-history.mjs). Subsequent loadEarlier requests
    // carry their own ?before cursor and use the PWA's actual limit.
    if (before === null && typeof historyFirstPageLimit === 'number' && historyFirstPageLimit > 0) {
      limit = Math.min(limit, historyFirstPageLimit);
    }
    const allMessages = chat ? chat.messages.map((m, i) => {
      const integerId = 1000 + i;  // chat-local, deterministic for assertions
      const out = {
        id: m.message_id != null ? m.message_id : integerId,
        role: m.role,
        content: m.content,
        // Use `!=` so smokes can intentionally drive timestamp=0
        // (mirrors the field-bug shape where parley.db.msg_links
        // had `created_at=0` and the bubble rendered at unix 0).
        timestamp: m.timestamp != null ? m.timestamp : (chat.lastActiveAt / 1000),
      };
      // Mirror the real plugin's surfacing of parley_id from
      // parley_msg_links — present when the live SSE round-trip
      // recorded a link, absent for legacy / other-channel rows.
      // Tests can opt in per-message by setting `parley_id` on the
      // mock chat's message dict.
      if (m.parley_id) out.parley_id = m.parley_id;
      // Who sent a user-role turn when it was not the user (origin "parley",
      // the meeting hand-off) — the real plugin's attach_origins.
      if (m.origin) out.origin = m.origin;
      if (m.display_text) out.display_text = m.display_text;
      // A live call's hand-over metadata (the plugin's msg_links.live_ask).
      if (m.live_ask) out.live_ask = m.live_ask;
      // Durable user attachments (user-upload lane): {url, mimeType, fileName, size}.
      if (Array.isArray(m.attachments)) out.attachments = m.attachments;
      // Tool-call linkage (hermes plugin /items extension, 2026-05-17).
      // role='tool' rows carry tool_call_id referencing back to the
      // assistant message that issued the call. role='assistant'
      // rows that orchestrated tool calls carry `tool_calls` (JSON
      // string — already serialized on disk; pass through verbatim).
      // PWA renderHistoryMessage routes these to activityRow to
      // reconstruct the "N tools · done" surface on history replay.
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
      if (m.tool_calls) out.tool_calls = m.tool_calls;
      // Tool-output preview (mirrors proxy/parley/history.ts
      // TOOL_PREVIEW_CHARS, 2026-10-12): a long tool result is cut on
      // the page; the full row is served by GET /messages/<id> below.
      if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > toolPreviewChars) {
        out.content = m.content.slice(0, toolPreviewChars);
        out.truncated = true;
        out.contentBytes = Buffer.byteLength(m.content, 'utf8');
        truncatedServed.push({ chatId, id: out.id });
      }
      // Notification kind annotation (approval, cron, reminder). The
      // projection's `isNotificationLikeItem` keys off `kind`; without
      // it, a seeded notification row gets projected as a normal
      // assistant bubble and the drill won't find the `notif:${sk}`
      // key. Pass through so smokes can seed durable approvals/crons.
      if (m.kind) out.kind = m.kind;
      // Artifact card rows (docs/ARTIFACTS.md): role 'notification',
      // kind 'artifact', the document/meeting in `artifact`.
      if (m.artifact) out.artifact = m.artifact;
      return out;
    }) : [];
    // Around (deep-drill) window takes precedence over before-paging.
    // BOUNDED CENTERED window: context above the target (~2/3 of limit)
    // + context below (~1/3), so payload is O(limit) regardless of how
    // deep the target sits. firstId/hasMore expose the older edge (toward
    // head); lastId/hasMoreNewer expose the newer edge (toward the live
    // tail). A deep window is "floating" — it reaches the tail only once
    // hasMoreNewer flips false (loaded the last row), at which point the
    // PWA may persist it. Mirrors the plugin's
    // list_messages_around_for_chat_with_state_db_source.
    if (around !== null) {
      const idx = allMessages.findIndex(
        (m) => String(m.parley_id || '') === around || String(m.id) === around,
      );
      let body;
      if (idx < 0) {
        body = {
          messages: [], firstId: null, hasMore: false,
          lastId: null, hasMoreNewer: false, targetFound: false,
        };
      } else {
        const ctxBefore = Math.max(20, Math.floor((limit * 2) / 3));
        const ctxAfter = Math.max(10, Math.floor(limit / 3));
        const start = Math.max(0, idx - ctxBefore);
        const end = Math.min(allMessages.length, idx + ctxAfter + 1);
        const window = allMessages.slice(start, end);
        body = {
          messages: window,
          firstId: window.length > 0 ? window[0].id : null,
          hasMore: start > 0,
          lastId: window.length > 0 ? window[window.length - 1].id : null,
          hasMoreNewer: end < allMessages.length,
          targetFound: true,
        };
      }
      await route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(body),
      });
      return;
    }
    // `after=<integer id>` — load-newer page (exclusive: id > after),
    // bounded by limit, walking a floating deep window forward toward the
    // live tail. lastId/hasMoreNewer expose the newer edge so the PWA
    // knows when it has connected the window to the tail.
    if (after !== null) {
      // Positional slice past the cursor row when it exists. The real
      // proxy pages by state.db rowid, where EVERY row has an integer
      // id; the mock persists live-POSTed rows with their SSE-shape
      // string ids (see the POST handler), so a pure `id > after`
      // numeric filter silently DROPPED them — a delta resume after a
      // reconnect then repainted stale pre-POST state over the newest
      // turn (surfaced by send-while-offline-queues). Fall back to the
      // numeric filter when the cursor row is gone.
      const cursorIdx = allMessages.findIndex((m) => typeof m.id === 'number' && m.id === after);
      const newer = cursorIdx >= 0
        ? allMessages.slice(cursorIdx + 1)
        : allMessages.filter((m) => typeof m.id === 'number' && m.id > after);
      const page = newer.slice(0, limit);
      const lastId = page.length > 0 ? page[page.length - 1].id : null;
      const hasMoreNewer = page.length < newer.length;
      // Mirror the real proxy (history.ts): an after-page that reaches
      // the live tail (hasMoreNewer=false) is a delta-resume snapshot
      // (#191) and carries the in-flight envelopes; intermediate pages
      // stay bare.
      const afterInflight = !hasMoreNewer ? (inflightByChat.get(chatId) || []) : [];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          messages: page,
          lastId: typeof lastId === 'number' ? lastId : null,
          hasMoreNewer,
          turnActive: turnActiveFor(chatId),
          ...lifecycleFields(chatId),
          ...(afterInflight.length > 0 ? { inflight: afterInflight } : {}),
        }),
      });
      return;
    }
    // Apply pagination. `before` is exclusive (return messages with
    // id < before); no `before` means "newest page". Slice tail-side.
    const upTo = before != null
      ? allMessages.findIndex((m) => typeof m.id === 'number' && m.id >= before)
      : allMessages.length;
    const sliceEnd = upTo < 0 ? allMessages.length : upTo;
    const sliceStart = Math.max(0, sliceEnd - limit);
    const messages = allMessages.slice(sliceStart, sliceEnd);
    const firstId = messages.length > 0 ? messages[0].id : null;
    const hasMore = sliceStart > 0;
    // Inflight envelopes — mirror the real proxy's behavior of
    // surfacing envelopes from in-flight turns (the user message +
    // tool calls + streaming reply deltas that haven't been
    // persisted to state.db yet). Tests opt in by calling
    // mock.setInflight(chatId, [envelopes...]). Only on fresh pages
    // (before=null) — older pages can't contain inflight by definition.
    const inflightEnvelopes = before === null ? (inflightByChat.get(chatId) || []) : [];
    const responseBody = {
      messages,
      firstId: typeof firstId === 'number' ? firstId : null,
      hasMore,
      turnActive: turnActiveFor(chatId),
      ...lifecycleFields(chatId),
      ...(inflightEnvelopes.length > 0 ? { inflight: inflightEnvelopes } : {}),
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(responseBody),
    });
  });

  // DELETE /api/parley/sessions/<chat_id> — drop from the in-memory map.
  await page.route(/.*\/api\/parley\/sessions\/[^/]+$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const url = new URL(route.request().url());
    const m = url.pathname.match(/\/sessions\/([^/]+)$/);
    const chatId = m ? decodeURIComponent(m[1]) : '';
    chats.delete(chatId);
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  // ── Setup surface (/api/parley/setup/*) ──
  // Default: configured — needs_setup false, no options. Without that,
  // running the suite against an UNCONFIGURED server (fresh worktree, no
  // .env → stub echo agent) pops the first-run wizard, whose overlay
  // intercepts pointer events over the whole page and breaks every
  // click-based smoke. A scenario opts in with mock.setSetup({...}).
  //
  // The mock stands in for the agent: an api-key flow reports `verifying`
  // and then settles on its own (a key containing "nocredit" fails the way
  // OpenRouter's check does; any other key connects); a device-code flow
  // hands out a code and waits until the scenario calls
  // mock.settleSetupFlow().
  const MOCK_SETUP_OPTIONS = [
    { id: 'openrouter', group: 'key', label: 'OpenRouter', kind: 'api-key', description: 'One key, many models. The easiest way to start.',
      default_model: 'anthropic/claude-sonnet-5.5', model_choices: ['anthropic/claude-sonnet-5.5', 'openai/gpt-6-astra', 'google/gemini-4-neon'],
      fields: [{ name: 'api_key', label: 'API key', type: 'secret', required: true, placeholder: 'sk-or-…', help_url: 'https://openrouter.ai/keys' }] },
    { id: 'openai', group: 'key', label: 'OpenAI', kind: 'api-key', description: 'An OpenAI platform key, billed per use.', default_model: 'gpt-6-astra',
      fields: [{ name: 'api_key', label: 'API key', type: 'secret', required: true, placeholder: 'sk-…', help_url: 'https://platform.openai.com/api-keys' }] },
    { id: 'anthropic', group: 'key', label: 'Anthropic', kind: 'api-key', description: 'An Anthropic API key, billed per use.', default_model: 'claude-sonnet-5',
      fields: [{ name: 'api_key', label: 'API key', type: 'secret', required: true, placeholder: 'sk-ant-…', help_url: 'https://console.anthropic.com/settings/keys' }] },
    { id: 'gemini', group: 'key', label: 'Google Gemini', kind: 'api-key', description: 'A Google AI Studio key.', default_model: 'gemini-3.8-flash',
      fields: [{ name: 'api_key', label: 'API key', type: 'secret', required: true, placeholder: 'AIza…', help_url: 'https://aistudio.google.com/apikey' }] },
    { id: 'chatgpt', group: 'subscription', label: 'ChatGPT', kind: 'device-code', description: 'Sign in with your ChatGPT plan. No key needed.',
      default_model: 'gpt-6-astra', fields: [] },
    { id: 'endpoint', group: 'self-hosted', label: 'Your own server', kind: 'endpoint', description: 'Any OpenAI-compatible endpoint: llama.cpp, vLLM, LM Studio, Ollama.',
      fields: [
        { name: 'base_url', label: 'Server address', type: 'url', required: true, placeholder: 'http://192.168.1.20:8000/v1' },
        { name: 'api_key', label: 'API key (if the server needs one)', type: 'secret', required: false },
        { name: 'model', label: 'Model', type: 'text', required: false, placeholder: "leave empty to use the server's first model" },
      ] },
  ];
  const MOCK_PROVIDER = { openrouter: ['openrouter', 'OpenRouter'], openai: ['openai-api', 'OpenAI'], anthropic: ['anthropic', 'Anthropic'],
    gemini: ['gemini', 'Google Gemini'], chatgpt: ['openai-codex', 'ChatGPT'], endpoint: ['custom', 'Your own server'] };
  // Parley's speech part. The mock stands in for the AUDIO BRIDGE only: a
  // catalogue shaped like audio-bridge/catalogue.py's (the same provider
  // records), an environment it "booted" with, and the env file a save
  // writes. The proxy's own code (speechCatalogue.ts) turns that into the
  // status document and validates a save, so the wizard is exercised
  // against the real translation, not a second copy of it.
  const speechCat = await import('../../proxy/parley/speechCatalogue.ts');
  const bridge = { running: {}, file: {}, down: false, autoRestart: false, fallbackPending: false, capabilities: {} };
  const OPENAI_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) }));
  const bridgeCatalogue = () => {
    const e = bridge.running;
    const key = (name, label, help_url, placeholder) => ({ name, label, type: 'secret', required: true, help_url, ...(placeholder ? { placeholder } : {}) });
    const DG = key('DEEPGRAM_API_KEY', 'Deepgram API key', 'https://console.deepgram.com/');
    const EL = key('ELEVENLABS_API_KEY', 'ElevenLabs API key', 'https://elevenlabs.io/app/settings/api-keys', 'sk_…');
    const OA = key('PARLEY_OPENAI_SPEECH_KEY', 'OpenAI API key', 'https://platform.openai.com/api-keys', 'sk-…');
    const full = ['batch', 'diarize', 'interim', 'keyterms', 'live'];
    const keyOf = { deepgram: 'DEEPGRAM_API_KEY', deepgram_aura: 'DEEPGRAM_API_KEY', elevenlabs: 'ELEVENLABS_API_KEY', openai: 'PARLEY_OPENAI_SPEECH_KEY' };
    const stt = e.PARLEY_AUDIO_STT_PROVIDER || 'deepgram';
    const tts = e.PARLEY_AUDIO_TTS_PROVIDER || 'deepgram_aura';
    // `bridge.capabilities['<slot>:<id>']` lets a scenario play a provider
    // that declares fewer capabilities (e.g. no vocabulary biasing).
    let slotId = 'stt';
    const opt = (id, label, description, field, capabilities, extra = {}) => ({ id, label, description, kind: 'api-key', fields: [field],
      capabilities: bridge.capabilities[`${slotId}:${id}`] || capabilities, available: true, configured: !!e[field.name], ...extra });
    const sttOptions = [
      opt('deepgram', 'Deepgram', 'Live and recorded transcription, with speaker labels for meetings.', DG, full),
      opt('elevenlabs', 'ElevenLabs Scribe', 'Live and recorded transcription, with speaker labels for meetings.', EL, full),
      opt('openai', 'OpenAI', 'Live and recorded transcription.', OA, ['batch', 'interim', 'keyterms', 'live'], { caveats: ['No speaker labels in meeting transcripts.'] }),
    ];
    slotId = 'tts';
    const ttsOptions = [
      opt('deepgram_aura', 'Deepgram Aura', 'Streaming speech in Deepgram Aura voices.', DG, ['streaming'], { voices: speechCat.AURA_VOICES }),
      opt('elevenlabs', 'ElevenLabs', 'Streaming speech in ElevenLabs voices.', EL, ['streaming']),
      opt('openai', 'OpenAI', 'Streaming speech in OpenAI voices.', OA, ['streaming'],
        { voices: OPENAI_VOICES, note: 'OpenAI retires the models behind this route on 2027-01-06; after that it needs a compatible server (PARLEY_OPENAI_SPEECH_BASE_URL).' }),
    ];
    return { slots: [
      { id: 'stt', label: 'Speech to text', select_env: 'PARLEY_AUDIO_STT_PROVIDER', current: { provider: stt, configured: !!e[keyOf[stt]] }, options: sttOptions },
      { id: 'tts', label: 'Text to speech', select_env: 'PARLEY_AUDIO_TTS_PROVIDER', current: { provider: tts, configured: !!e[keyOf[tts]] }, options: ttsOptions },
      { id: 'live', label: 'Live voice', select_env: null, usage: 'To use it, pick Duplex in the call button’s options (the arrow beside it).',
        current: e.PARLEY_LIVE_URL ? { provider: 'realtime', configured: true } : null, options: [
          { id: 'realtime', label: 'Realtime-compatible server', kind: 'endpoint', available: true, configured: !!e.PARLEY_LIVE_URL,
            description: "A speech-to-speech model that holds the call and hands work to your agent. Any server that speaks the OpenAI Realtime protocol: OpenAI's, or your own.",
            capabilities: ['delegation', 'interruption', 'speech-to-speech', 'transcripts'],
            fields: [
              { name: 'PARLEY_LIVE_URL', label: 'Server URL', type: 'url', required: true, placeholder: 'ws://127.0.0.1:8000/v1/realtime' },
              { name: 'PARLEY_LIVE_API_KEY', label: 'API key', type: 'secret', required: false },
              { name: 'PARLEY_LIVE_MODEL', label: 'Model', type: 'text', required: false, placeholder: 'gpt-realtime' },
              { name: 'PARLEY_LIVE_VOICE', label: 'Voice', type: 'text', required: false, placeholder: 'marin' },
            ],
            presets: [{ id: 'openai', label: 'OpenAI', values: { PARLEY_LIVE_URL: 'wss://api.openai.com/v1/realtime', PARLEY_LIVE_MODEL: 'gpt-realtime' },
              requires: ['PARLEY_LIVE_API_KEY'], help_url: 'https://developers.openai.com/api/docs/guides/realtime-websockets' },
            // audio-bridge/live_voice.py REALTIME_INFO's Sage preset, as the bridge declares it.
            { id: 'sage', label: 'Sage', values: { PARLEY_LIVE_URL: '', PARLEY_LIVE_MODEL: '', PARLEY_LIVE_VOICE: '' },
              placeholders: { PARLEY_LIVE_URL: 'wss://your-gpu-host:10443/v1/realtime', PARLEY_LIVE_API_KEY: 'not needed', PARLEY_LIVE_MODEL: 'not needed' },
              choices: { PARLEY_LIVE_VOICE: [{ id: '', label: 'Server default' }, { id: 'jon', label: 'Jon' }, { id: 'thalia', label: 'Thalia' }] },
              requires: [], help_url: 'https://github.com/jscholz/sage-realtime' }] },
          { id: 'gemini-live', label: 'Gemini Live', description: "Google's live speech model. It speaks a different protocol.", kind: 'endpoint',
            fields: [], capabilities: [], available: false, configured: false, note: 'via a Realtime-compatible gateway' },
        ] },
    ] };
  };
  const speechNow = () => {
    // The proxy's own read-aloud route has a Deepgram key as soon as one is saved.
    const has = !!bridge.file.DEEPGRAM_API_KEY;
    const source = bridge.down ? 'fallback' : 'bridge';
    const cat = bridge.down ? speechCat.fallbackCatalogue(has) : bridgeCatalogue();
    const effective = speechCat.buildEffective(cat, source, has);
    const view = { ...speechCat.buildSpeechStatus(cat, source, bridge.file, { fallbackRestartPending: bridge.fallbackPending }), effective };
    return { cat, view, effective };
  };
  /** Put the mock bridge in a state. `connected`: true = Deepgram for both
   *  speech slots; or `{ stt, tts, live }` provider ids (live: true).
   *  `restart_required`: saved but the bridge has not restarted.
   *  `save_needs_restart: false`: a save restarts the bridge by itself.
   *  `bridge_down`: the bridge does not answer (fallback). */
  const setSpeech = (sp = {}) => {
    const file = {};
    const keyOf = { deepgram: 'DEEPGRAM_API_KEY', deepgram_aura: 'DEEPGRAM_API_KEY', elevenlabs: 'ELEVENLABS_API_KEY', openai: 'PARLEY_OPENAI_SPEECH_KEY' };
    const c = sp.connected === true ? { stt: 'deepgram', tts: 'deepgram_aura' } : (sp.connected || {});
    if (c.stt) { file.PARLEY_AUDIO_STT_PROVIDER = c.stt; file[keyOf[c.stt]] = 'saved-key'; }
    if (c.tts) { file.PARLEY_AUDIO_TTS_PROVIDER = c.tts; file[keyOf[c.tts]] = 'saved-key'; }
    if (c.live) file.PARLEY_LIVE_URL = 'ws://127.0.0.1:8000/v1/realtime';
    bridge.file = file;
    bridge.running = sp.restart_required === true ? {} : { ...file };
    bridge.autoRestart = sp.save_needs_restart === false;
    bridge.down = sp.bridge_down === true;
    bridge.fallbackPending = false;
    bridge.capabilities = sp.capabilities || {};
  };
  setSpeech({ connected: true });
  // What speech can do right now — the document the app gates its speech
  // settings on (proxy: GET /api/parley/speech/effective).
  const speechEffectiveRequests = [];
  await page.route(/.*\/api\/parley\/speech\/effective(?:\?.*)?$/, async (route) => {
    speechEffectiveRequests.push(Date.now());
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(speechNow().effective) });
  });
  let setupDoc = { needs_setup: false, source: 'none', chat: null, options: [] };
  // What the bridge's live-voice connection test answers (setLiveTest).
  let liveTestAnswer = { state: 'reachable', detail: 'Connected; the server heard the test audio.', server: 'wss://gpu.example:10443/v1/realtime',
    checks: { reachable: true, session: true, audio: { ok: true, ms: 1380, event: 'input_audio_buffer.speech_started' } },
    health: { ready: true, busy: false, conversations: 0, max_conversations: 2 } };
  let liveTestDelayMs = 0;
  // The Parley box's `memory` part (its embedding tool's catalogue): a scenario
  // hands a function that returns it (null = not a box, the default).
  let memoryPart = null;
  const setupFlows = new Map();          // flow_id → flow
  const setupLog = [];                   // every setup request: {route, option_id?, fields?, model?, detail?}
  let setupVerifyMs = 600;
  const setupConnected = (flow, model) => {
    const [provider, label] = MOCK_PROVIDER[flow.option_id] || [flow.option_id, flow.option_id];
    setupDoc.needs_setup = false;
    setupDoc.chat = { status: 'ready', provider, provider_label: label, model };
    Object.assign(flow, { status: 'done', message: `Connected: ${label} · ${model}`, updated_at: Date.now() / 1000 });
  };
  await page.route(/.*\/api\/parley\/setup(?:\/.*)?(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const sub = url.pathname.replace(/^.*\/api\/parley\/setup/, '');
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    let body = {}; try { body = route.request().postDataJSON() || {}; } catch {}
    if (method === 'GET' && sub === '/status') {
      setupLog.push({ route: 'status', detail: url.searchParams.get('detail') === '1' });
      const speech = speechNow().view;
      const memory = memoryPart ? memoryPart() : null;
      return json({ ...setupDoc, speech, ...(memory ? { memory } : {}), needsSetup: setupDoc.needs_setup, restart_required: speech.restart_required,
        upstream: { ok: true, kind: 'custom', llm: null }, ollama: { detected: false, models: [] },
        voice: { configured: speech.slots[0].status !== 'missing' } });
    }
    if (method === 'POST' && sub === '/connect') {
      const option = (setupDoc.options || []).find((o) => o.id === body.option_id);
      // The log records which fields were sent, never their values.
      setupLog.push({ route: 'connect', option_id: body.option_id, fields: Object.keys(body.values || {}), model: body.model || null });
      if (!option) return json({ error: { message: 'unknown option' } }, 404);
      const missing = option.fields.find((f) => f.required && !String(body.values?.[f.name] || '').trim());
      if (missing) return json({ error: { message: `${missing.label} is required` } }, 400);
      const now = Date.now() / 1000;
      const flow = { flow_id: `setupflow-${String(setupFlows.size + 1).padStart(4, '0')}`, kind: option.kind, option_id: option.id,
        status: 'starting', created_at: now, updated_at: now };
      setupFlows.set(flow.flow_id, flow);
      const model = body.model || body.values?.model || option.default_model || 'mock-model';
      if (option.kind === 'device-code') {
        Object.assign(flow, { status: 'waiting', message: 'Waiting for you to approve the sign-in…',
          verification_url: 'https://auth.openai.com/codex/device', user_code: 'AFFT-6CGBM', expires_at: now + 900, model });
      } else {
        Object.assign(flow, { status: 'verifying', message: `Checking the key with ${option.label}…` });
        const key = String(body.values?.api_key || '');
        setTimeout(() => {
          if (flow.status !== 'verifying') return;
          if (key.includes('nocredit')) {
            Object.assign(flow, { status: 'error', updated_at: Date.now() / 1000,
              error: 'This OpenRouter key has no credit left. Add credit at openrouter.ai/settings/credits, then try again.' });
          } else setupConnected(flow, model);
        }, setupVerifyMs);
      }
      const { model: _m, ...view } = flow;
      return json(view);
    }
    if (method === 'POST' && sub === '/probe') {
      setupLog.push({ route: 'probe', option_id: body.option_id, fields: Object.keys(body.values || {}) });
      return json({ ok: true, models: ['qwen4-35b-a3b', 'llama-3.3-70b'], detail: '' });
    }
    if (method === 'POST' && sub === '/speech') {
      // The log records which slot/option and which fields, never a value.
      setupLog.push({ route: 'speech', slot: body.slot || null, option_id: body.option_id || null, fields: Object.keys(body.values || {}).filter((k) => String(body.values[k] || '').trim()) });
      const plan = speechCat.planSave(speechNow().cat, body, bridge.file);
      if ('status' in plan) return json({ error: { message: plan.message } }, plan.status);
      // The provider's own refusal, the way Deepgram words it.
      if (Object.values(plan.secrets).some((v) => v.includes('invalid'))) return json({ error: { message: 'Invalid credentials.' } }, 400);
      for (const [k, v] of Object.entries(plan.patch)) { if (v === null) delete bridge.file[k]; else bridge.file[k] = v; }
      if (bridge.down) bridge.fallbackPending = true;
      if (bridge.autoRestart) bridge.running = { ...bridge.file };
      const speech = speechNow().view;
      const state = speech.slots.find((sl) => sl.id === plan.slot.id)?.options.find((o) => o.id === plan.option.id)?.state;
      const secretsGiven = Object.keys(plan.secrets);
      // Deepgram and OpenAI keys can be checked for free; ElevenLabs and an own server cannot.
      const verified = secretsGiven.length === 0 ? undefined : secretsGiven.every((k) => k === 'DEEPGRAM_API_KEY' || k === 'PARLEY_OPENAI_SPEECH_KEY');
      return json({ ok: true, speech, slot: plan.slot.id, option_id: plan.option.id, state: state === 'current' ? 'connected' : 'saved',
        restart_required: speech.restart_required, restart: bridge.autoRestart ? { ran: true, ok: true } : { ran: false },
        ...(verified === undefined ? {} : { verified }) });
    }
    if (method === 'POST' && sub === '/speech/test') {
      // "Test connection" (proxy setup.ts handleSetupSpeechTest): the real
      // planner validates, the scenario says what the bridge found.
      const plan = speechCat.planTest(speechNow().cat, body);
      if ('status' in plan) return json({ error: { message: plan.message } }, plan.status);
      setupLog.push({ route: 'speech-test', option_id: plan.option.id, fields: Object.keys(plan.values) });
      if (liveTestDelayMs) await new Promise((r) => setTimeout(r, liveTestDelayMs));
      if (!liveTestAnswer) return json({ error: { message: 'The audio service did not run the test (it may need a restart to learn how).' } }, 502);
      return json({ ok: true, ...liveTestAnswer });
    }
    const fm = sub.match(/^\/flows\/([^/]+)(\/cancel)?$/);
    if (fm) {
      const flow = setupFlows.get(decodeURIComponent(fm[1]));
      if (fm[2] && method === 'POST') {
        setupLog.push({ route: 'cancel', flow_id: fm[1] });
        if (flow && !['done', 'error', 'cancelled'].includes(flow.status)) flow.status = 'cancelled';
        return json({ ok: true, status: flow ? flow.status : 'expired' });
      }
      if (method === 'GET') {
        if (!flow) return json({ error: { message: 'no such flow (expired?)' } }, 404);
        const { model: _m, ...view } = flow;
        return json(view);
      }
    }
    return json({ error: { message: 'not found' } }, 404);
  });

  // ── Meeting capture (proxy capture.ts contract, minimal mock) ──
  // In-memory manifests + segment acks; `setCaptureOutage(true)` makes
  // segment POSTs 503 so smokes can exercise the durable-uploader
  // retry path. Mirrors the two-phase lifecycle (2026-08-18 postmortem):
  // create → 'pending'; POST /activate (or a first segment) →
  // 'recording'; /abort-start fails in place; /discard tombstones;
  // DELETE is guarded exactly like the real server. Every lifecycle
  // call is logged so smokes can assert "DELETE was never called".
  const captures = new Map();
  let markPosts = 0;
  let captureListFiltersKinds = true;
  const captureLifecycle = [];   // { action, id, body? } in arrival order
  let captureOutage = false;
  // `setCaptureOffline(true)` = NO network at all for the capture API:
  // every request aborts like a phone in a windowless room (offline-first
  // meeting mode, 2026-10-05). Distinct from the outage, which answers.
  let captureOffline = false;
  const offlineAbort = (route) => route.abort('internetdisconnected');
  // Regex, not the '**/api/parley/captures' glob: globs must match the
  // FULL url, so `?include=discarded` (the Recently-Deleted UI's opt-in
  // view, B2) fell through to the real isolated server — which knows
  // none of the mock's captures and answered an empty list.
  // ── Docs shelf sync (proxy docShelf.ts, 2026-10-24) ────────────────
  // In-memory shelf + doc_show content cache. `setDocShelf` lets a smoke
  // play "the other device" (bumps the version + broadcasts the envelope).
  let docShelf = { version: 0, updatedAt: 0, by: '', order: [], docs: {} };
  const docCache = new Map();
  const docIdFor = (p, title) => {
    const key = (p && p.trim()) || `title:${(title || '').trim().toLowerCase()}`;
    let h = 5381;
    for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16);
  };
  const mergeShelf = (incoming) => {
    const list = Array.isArray(incoming.docs) ? incoming.docs : Object.values(incoming.docs || {});
    const inDocs = {};
    for (const d of list) if (d && typeof d.id === 'string') inDocs[d.id] = { updatedAt: Date.now(), format: 'text', ...d };
    const inOrder = (Array.isArray(incoming.order) ? incoming.order : []).filter((id) => inDocs[id]);
    for (const id of Object.keys(inDocs)) if (!inOrder.includes(id)) inOrder.push(id);
    let docs, order;
    if (incoming.base_version === docShelf.version) { docs = inDocs; order = inOrder; }
    else {
      docs = { ...docShelf.docs };
      for (const d of Object.values(inDocs)) { const prev = docs[d.id]; if (!prev || d.updatedAt >= prev.updatedAt) docs[d.id] = d; }
      order = [...inOrder];
      for (const id of docShelf.order) if (docs[id] && !order.includes(id)) order.push(id);
      for (const id of Object.keys(docs)) if (!order.includes(id)) order.push(id);
    }
    // Recently closed (proxy docShelf.ts 2026-11-07): what this merge
    // dropped, newest first, capped at 10; reopened ids leave.
    const now = Date.now();
    const dropped = Object.values(docShelf.docs || {}).filter((d) => !docs[d.id]).map((d) => ({ ...d, closedAt: now }));
    const seen = new Set(); const closed = [];
    for (const c of [...dropped, ...(docShelf.closed || [])]) { if (docs[c.id] || seen.has(c.id)) continue; seen.add(c.id); closed.push(c); if (closed.length >= 10) break; }
    docShelf = { version: docShelf.version + 1, updatedAt: now, by: String(incoming.by || ''), order, docs, closed };
    broadcast({ type: 'doc_shelf_changed', chat_id: 'parley:docs', version: docShelf.version, by: docShelf.by });
    return docShelf;
  };
  // Composer drafts sync (proxy drafts.ts, 2026-11-03): per chat, newest
  // edit wins; empty text is a tombstone (a send). `setRemoteDraft`
  // plays another device.
  let draftsState = { version: 0, drafts: {} };
  const mergeDraft = (chatId, incoming) => {
    const now = Date.now();
    const claimed = Number(incoming.updatedAt);
    const row = { text: typeof incoming.text === 'string' ? incoming.text : '', updatedAt: Number.isFinite(claimed) && claimed > 0 ? Math.min(claimed, now + 60_000) : now, by: String(incoming.by || '') };
    const prev = draftsState.drafts[chatId];
    if (prev && prev.updatedAt > row.updatedAt) return { version: draftsState.version, chat_id: chatId, draft: prev, applied: false };
    if (prev && prev.updatedAt === row.updatedAt && prev.text === row.text) return { version: draftsState.version, chat_id: chatId, draft: prev, applied: true };
    draftsState = { version: draftsState.version + 1, drafts: { ...draftsState.drafts, [chatId]: row } };
    broadcast({ type: 'drafts_changed', chat_id: 'parley:drafts', draft_chat_id: chatId, version: draftsState.version, by: row.by, updated_at: row.updatedAt });
    return { version: draftsState.version, chat_id: chatId, draft: row, applied: true };
  };
  await page.route(/.*\/api\/parley\/drafts$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(draftsState) });
  });
  await page.route(/.*\/api\/parley\/drafts\/[^/?]+$/, async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    const chatId = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop());
    let body = {};
    try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mergeDraft(chatId, body)) });
  });
  await page.route(/.*\/api\/parley\/docs\/shelf$/, async (route) => {
    const method = route.request().method();
    if (method === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(docShelf) });
    if (method === 'PUT') {
      let body = {};
      try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mergeShelf(body)) });
    }
    return route.fallback();
  });
  await page.route(/.*\/api\/parley\/docs\/[0-9a-f]{1,8}$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const id = new URL(route.request().url()).pathname.split('/').pop();
    const doc = docCache.get(id);
    if (!doc) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not_cached' }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(doc) });
  });

  await page.route(/.*\/api\/parley\/captures(?:\?.*)?$/, async (route) => {
    if (captureOffline) return offlineAbort(route);
    // GET = the capture list meetingsIndex fetches at boot (and on
    // capture_changed envelopes). Served from the mock's map so
    // has-recording drawer state is test-controlled — falling back to
    // the real dev proxy here would leak whatever real captures exist
    // on the host into the smoke.
    if (route.request().method() === 'GET') {
      // Default view hides Recently Deleted, like the real server
      // (?include=discarded opts in).
      const includeDiscarded = /[?&]include=discarded\b/.test(route.request().url());
      // Live calls are left out unless ?kind= asks (proxy capture.ts
      // captureListKind); `setCaptureListFiltersKinds(false)` plays a
      // server from before that, to prove the client does not count a
      // call as a meeting either.
      const km = /[?&]kind=([^&#]*)/.exec(route.request().url());
      const kind = km && ['live-call', 'all'].includes(km[1]) ? km[1] : 'meeting';
      const rows = Array.from(captures.values())
        .filter((c) => includeDiscarded || c.status !== 'discarded')
        .filter((c) => !captureListFiltersKinds || kind === 'all' || (c.kind === 'live-call' ? 'live-call' : 'meeting') === kind);
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ captures: rows }),
      });
    }
    if (route.request().method() !== 'POST') return route.fallback();
    let body;
    try { body = JSON.parse(route.request().postData() || '{}'); } catch { body = {}; }
    // Client-minted id (offline-first recorder): adopt it verbatim; a
    // replay of a known id answers 200 with the existing manifest —
    // matches proxy/parley/capture.ts createOrGetCapture.
    if (typeof body.id === 'string' && body.id) {
      if (!/^cap_[0-9]+_[0-9a-f]{6}$/.test(body.id)) {
        return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: `invalid capture id: ${body.id}` }) });
      }
      const existing = captures.get(body.id);
      if (existing) {
        captureLifecycle.push({ action: 'create-replay', id: body.id });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ capture: existing }) });
      }
    }
    const id = (typeof body.id === 'string' && body.id) || `cap_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const capture = {
      id,
      title: body.title || `Meeting ${new Date().toISOString().slice(0, 10)}`,
      linked_chat: body.linked_chat === 'new'
        ? `parley:mock-capture-${Math.random().toString(16).slice(2, 8)}`
        : (body.linked_chat || null),
      ...(body.minted_session === true ? { minted_session: true } : {}),
      diarize: body.diarize !== false,
      status: 'pending',
      started_at: Date.now(),
      ended_at: null,
      speakers: {},
      segments: [],
    };
    captures.set(id, capture);
    captureLifecycle.push({ action: 'create', id });
    await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ capture }) });
  });
  // Two-phase lifecycle verbs (postmortem 2026-08-18): activate,
  // abort-start, discard, restore, purge. One route, dispatch on tail.
  await page.route(/.*\/api\/parley\/captures\/[^/]+\/(activate|abort-start|discard|restore|purge)$/, async (route) => {
    if (captureOffline) return offlineAbort(route);
    if (route.request().method() !== 'POST') return route.fallback();
    const m = new URL(route.request().url()).pathname
      .match(/\/captures\/([^/]+)\/(activate|abort-start|discard|restore|purge)$/);
    const cap = captures.get(m ? m[1] : '');
    const verb = m ? m[2] : '';
    let body;
    try { body = JSON.parse(route.request().postData() || '{}'); } catch { body = {}; }
    captureLifecycle.push({ action: verb, id: m ? m[1] : '', body });
    const reply = (status, payload) => route.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(payload),
    });
    if (!cap) return reply(404, { error: 'unknown capture' });
    if (verb === 'activate') {
      if (cap.status === 'recording') return reply(200, { capture: cap });
      if (cap.status !== 'pending') return reply(409, { error: `capture is ${cap.status}; cannot activate` });
      cap.status = 'recording';
      cap.activated_at = Date.now();
      // Mirror proxy/parley/captureTranscribe.ts onActivated (2026-11-02):
      // the live transcript doc goes to the shelf the moment the
      // recording is real, empty but honest about what it waits for.
      const docPath = `/captures/${cap.id}/transcript.md`;
      const env = {
        type: 'doc_show', chat_id: cap.linked_chat || '', title: `${cap.title} (live)`,
        content: `# ${cap.title}\n\n_Live transcript — recording in progress; the first words land after audio uploads._\n`,
        format: 'markdown', path: docPath, displayed_at: Date.now(), source: 'capture', capture_id: cap.id, duration_ms: 0,
      };
      const docId = docIdFor(docPath, env.title);
      docCache.set(docId, { id: docId, title: env.title, content: env.content, format: 'markdown',
        path: docPath, chat_id: env.chat_id, source: 'capture', capture_id: cap.id, displayed_at: env.displayed_at });
      broadcast(env);
      return reply(200, { capture: cap });
    }
    if (verb === 'abort-start') {
      if (cap.status === 'failed') return reply(200, { capture: cap });
      if (cap.status !== 'pending') return reply(409, { error: `capture is ${cap.status}; abort-start only applies to a pending capture` });
      if (cap.segments.length) return reply(409, { error: 'capture has segments; use /discard' });
      cap.status = 'failed';
      cap.failed_reason = body.reason || 'startup aborted';
      cap.ended_at = Date.now();
      return reply(200, { capture: cap });
    }
    if (verb === 'discard') {
      if (cap.status !== 'discarded') {
        cap.pre_discard_status = cap.status;
        cap.status = 'discarded';
        cap.discarded_at = Date.now();
        if (!cap.ended_at) cap.ended_at = Date.now();
      }
      return reply(200, { capture: cap });
    }
    if (verb === 'restore') {
      if (cap.status !== 'discarded') return reply(409, { error: `capture is ${cap.status}; only discarded captures can be restored` });
      cap.status = (cap.pre_discard_status === 'complete' || cap.pre_discard_status === 'failed')
        ? cap.pre_discard_status
        : (cap.segments.length ? 'complete' : 'failed');
      delete cap.discarded_at;
      delete cap.pre_discard_status;
      return reply(200, { capture: cap });
    }
    // purge — discarded-only, irreversible.
    if (cap.status !== 'discarded') return reply(409, { error: `capture is ${cap.status}; purge requires Recently Deleted` });
    captures.delete(cap.id);
    return reply(200, { ok: true, purged: cap.id });
  });
  await page.route(/.*\/api\/parley\/captures\/[^/]+\/segments\/\d+$/, async (route) => {
    if (captureOffline) return offlineAbort(route);
    if (route.request().method() !== 'POST') return route.fallback();
    if (captureOutage) {
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"outage"}' });
    }
    const m = new URL(route.request().url()).pathname.match(/\/captures\/([^/]+)\/segments\/(\d+)$/);
    const cap = captures.get(m ? m[1] : '');
    if (!cap) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"unknown capture"}' });
    // Terminal/discarded captures freeze segments ('frozen' is
    // load-bearing — the uploader parks and keeps its durable copy).
    if (cap.status === 'complete' || cap.status === 'failed' || cap.status === 'discarded') {
      return route.fulfill({
        status: 409, contentType: 'application/json',
        body: JSON.stringify({ error: `capture is ${cap.status}; segments are frozen` }),
      });
    }
    // Legacy-compat gate: a first segment on a pending capture implies
    // activation (matches proxy/parley/capture.ts).
    if (cap.status === 'pending') {
      cap.status = 'recording';
      cap.activated_at = Date.now();
      captureLifecycle.push({ action: 'activate-implied', id: cap.id });
    }
    const seq = Number(m[2]);
    const duplicate = cap.segments.some((s) => s.seq === seq);
    if (!duplicate) {
      cap.segments.push({ seq, bytes: (route.request().postDataBuffer() || Buffer.alloc(0)).length });
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, seq, duplicate }) });
  });
  await page.route(/.*\/api\/parley\/captures\/[^/]+\/stop$/, async (route) => {
    if (captureOffline) return offlineAbort(route);
    if (route.request().method() !== 'POST') return route.fallback();
    const m = new URL(route.request().url()).pathname.match(/\/captures\/([^/]+)\/stop$/);
    const cap = captures.get(m ? m[1] : '');
    captureLifecycle.push({ action: 'stop', id: m ? m[1] : '' });
    // Idempotent; a still-pending capture stays pending (server sweep
    // fails it in place later) — matches proxy/parley/capture.ts.
    if (cap && cap.status === 'recording') { cap.status = 'complete'; cap.ended_at = Date.now(); }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ capture: cap || null }) });
  });
  // GET/HEAD /captures/{id}/audio — the player strip's engine. Real
  // server: 404 unknown, 409 while live, 410 purged, else the stitched
  // m4a. The mock has no ffmpeg; a capture may carry a scripted `audio`
  // reply (setCaptureAudio) so smokes can drive the strip's failure
  // surfacing (Regression: a swallowed rejection looked like a
  // dead button).
  await page.route(/.*\/api\/parley\/captures\/[^/]+\/audio(?:\?.*)?$/, async (route) => {
    const method = route.request().method();
    if (method !== 'GET' && method !== 'HEAD') return route.fallback();
    const m = new URL(route.request().url()).pathname.match(/\/captures\/([^/]+)\/audio$/);
    const cap = captures.get(m ? m[1] : '');
    const reply = (status, payload) => route.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(payload),
    });
    if (!cap) return reply(404, { error: 'unknown capture' });
    if (cap.audio) {
      return route.fulfill({
        status: cap.audio.status,
        contentType: cap.audio.contentType || 'application/json',
        body: cap.audio.body ?? JSON.stringify({ error: cap.audio.error || 'audio unavailable' }),
      });
    }
    if (cap.status !== 'complete' && cap.status !== 'failed') {
      return reply(409, { error: `capture is ${cap.status}; playback is available once it completes` });
    }
    return reply(404, { error: 'mock has no stitched audio for this capture' });
  });
  // GET /captures/{id}/lines — stored call or meeting lines.
  await page.route(/.*\/api\/parley\/captures\/[^/]+\/lines(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const m = new URL(route.request().url()).pathname.match(/\/captures\/([^/]+)\/lines$/);
    const cap = captures.get(m ? m[1] : '');
    const reply = (status, payload) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    if (!cap) return reply(404, { error: 'unknown capture' });
    return reply(200, { capture_id: cap.id, lines: cap.lines || [] });
  });
  // GET /captures/{id}/transcript — the reconcile heal path (stale
  // "(live)" shelf docs, Regression). Mirrors the real
  // server: 404 for unknown captures or no transcript content;
  // discarded → status + title WITHOUT content.
  await page.route(/.*\/api\/parley\/captures\/[^/]+\/transcript(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const m = new URL(route.request().url()).pathname.match(/\/captures\/([^/]+)\/transcript$/);
    const cap = captures.get(m ? m[1] : '');
    const reply = (status, payload) => route.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(payload),
    });
    if (!cap) return reply(404, { error: 'unknown capture' });
    if (cap.status === 'discarded') {
      return reply(200, { capture_id: cap.id, status: cap.status, title: cap.title });
    }
    if (typeof cap.transcript !== 'string') {
      return reply(404, { error: `capture ${cap.id} has no transcript` });
    }
    return reply(200, {
      capture_id: cap.id, status: cap.status, title: cap.title,
      format: 'markdown', content: cap.transcript,
      // Reopen support (2026-10-09): identity + chat, like the real server.
      path: cap.transcript_path || `/w/${cap.id}/transcript.md`,
      chat_id: cap.linked_chat || null,
      started_at: cap.started_at,
    });
  });
  await page.route(/.*\/api\/parley\/captures\/[^/]+$/, async (route) => {
    // GET = single-capture manifest fetch (the stale-doc reconcile's
    // status probe). Served from the mock's map like the list route —
    // falling back to the isolated real server would 404 every mock
    // capture and make the reconciler DELETE docs the smoke seeded.
    if (route.request().method() === 'GET') {
      const gm = new URL(route.request().url()).pathname.match(/\/captures\/([^/]+)$/);
      const gcap = captures.get(gm ? gm[1] : '');
      return route.fulfill({
        status: gcap ? 200 : 404, contentType: 'application/json',
        body: JSON.stringify(gcap ? { capture: gcap } : { error: 'unknown capture' }),
      });
    }
    if (route.request().method() === 'PATCH') {
      const pm = new URL(route.request().url()).pathname.match(/\/captures\/([^/]+)$/);
      const pcap = captures.get(pm ? pm[1] : '');
      if (!pcap) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"unknown capture"}' });
      let pbody; try { pbody = JSON.parse(route.request().postData() || '{}'); } catch { pbody = {}; }
      if (typeof pbody.title === 'string' && pbody.title.trim()) pcap.title = pbody.title.trim();
      captureLifecycle.push({ action: 'patch', id: pcap.id, body: pbody });
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ capture: pcap, session_titled: pbody.rename_session === true && !!pcap.linked_chat }) });
    }
    if (route.request().method() !== 'DELETE') return route.fallback();
    const m = new URL(route.request().url()).pathname.match(/\/captures\/([^/]+)$/);
    const cap = captures.get(m ? m[1] : '');
    captureLifecycle.push({ action: 'delete', id: m ? m[1] : '' });
    if (!cap) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"unknown capture"}' });
    }
    // Safety-mapped like the real server (2026-08-18 incident): legacy
    // DELETE on anything live/segment-bearing tombstones (soft
    // discard); empty pending fails in place; discarded → 409; only a
    // terminal empty husk is actually removed.
    if (cap.status === 'discarded') {
      return route.fulfill({
        status: 409, contentType: 'application/json',
        body: JSON.stringify({ error: 'capture is in Recently Deleted; use /purge' }),
      });
    }
    if (cap.segments.length || cap.status === 'recording' || cap.status === 'transcribing') {
      cap.pre_discard_status = cap.status;
      cap.status = 'discarded';
      cap.discarded_at = Date.now();
      if (!cap.ended_at) cap.ended_at = Date.now();
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, deleted: cap.id }) });
    }
    if (cap.status === 'pending') {
      cap.status = 'failed';
      cap.failed_reason = 'legacy DELETE on a pending capture — failed in place';
      cap.ended_at = Date.now();
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, deleted: cap.id }) });
    }
    captures.delete(cap.id);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, deleted: cap.id }) });
  });
  // Retired route (the mark button is gone): the server accepts and
  // ignores it for old clients. Counted so a smoke can prove the web
  // client never sends one.
  await page.route(/.*\/api\/parley\/captures\/[^/]+\/marks$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    markPosts += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, ignored: true }) });
  });

  // POST /api/parley/messages — fire-and-forget, returns 202.
  // Body has {chat_id, text}. Auto-creates the chat in our map and
  // schedules a reply envelope on the persistent stream.
  await page.route('**/api/parley/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (streamOutage) return route.abort('connectionfailed');
    let body;
    try { body = JSON.parse(route.request().postData() || '{}'); }
    catch { body = {}; }
    const chatId = body.chat_id;
    const text = body.text || '';
    if (chatId) openTurns.add(chatId);   // a turn is running until this chat's reply_final
    // user_message_id may ride on the body OR on metadata.
    // Mirrors what real plugin reads — see backends/hermes/plugin/__init__.py.
    const incomingUserMsgId =
      body.user_message_id
      || (body.metadata && body.metadata.user_message_id)
      || null;
    if (chatId) {
      let chat = chats.get(chatId);
      if (!chat) {
        chat = { chatId, title: '', messages: [], lastActiveAt: Date.now() };
        chats.set(chatId, chat);
      }
      // Mirror plugin behavior: emit a user_message envelope BEFORE
      // dispatch so cross-device clients render the bubble. Echo back
      // the PWA-supplied user_message_id (if any) so the originating
      // device's renderedMessages.upsert collapses idempotently.
      const userMsgId = incomingUserMsgId || `umsg_mock_${envelopeId + 1}${idEpochTag()}`;
      // A smoke can script the agent's reply to a message (e.g. hermes'
      // /branch answer with its /?chat= link): setReplier((text, chatId) => string | null).
      const scripted = replier ? replier(text, chatId) : null;
      const replyText = typeof scripted === 'string' ? scripted : `[mock] echo: ${text}`;
      const messageId = `mock-msg-${envelopeId + 1}${idEpochTag()}`;
      // Persist the user+assistant rows with their SSE-shape ids so a
      // later history-fetch returns parley_id matching what the live
      // user_message / reply_final envelopes carried. Without this, the
      // smoke's history endpoint mints synthetic ids that DON'T match
      // the optimistic-bubble or user_message keys — and the smoke
      // silently exercises a different upsert path than production.
      // Reproducing Regression: the user bubble in production
      // is keyed by umsg_*, the history-replay path ALSO needs to upsert
      // with umsg_* (via parley_id) for the bubble to render after a
      // switch-away-and-back clear-and-replay.
      chat.messages.push({
        role: 'user',
        content: text,
        message_id: userMsgId,
        parley_id: userMsgId,
        timestamp: Date.now() / 1000,
      });
      chat.lastActiveAt = Date.now();
      if (!autoReplyEnabled) {
        // Test wants to drive envelopes manually — skip the auto-
        // reply but still broadcast user_message so cross-device
        // optimistic-bubble dedup works. Tests that explicitly want
        // to assert the PWA's optimistic user-bubble path can set
        // suppressUserMessageBroadcast=true to silence this echo.
        if (!suppressUserMessageBroadcast) {
          setTimeout(() => {
            broadcast({
              type: 'user_message',
              chat_id: chatId,
              message_id: userMsgId,
              text,
            });
          }, 0);
        }
      } else {
      setTimeout(() => {
        broadcast({
          type: 'user_message',
          chat_id: chatId,
          message_id: userMsgId,
          text,
        });
        const turnId = `turn_${userMsgId}`;
        if (turnLifecycle) broadcast({ type: 'turn_start', chat_id: chatId, turn_id: turnId, user_message_id: userMsgId });
        broadcast({ type: 'typing', chat_id: chatId });
        broadcast({
          type: 'reply_delta',
          chat_id: chatId,
          text: replyText,
          message_id: messageId,
        });
        broadcast({ type: 'reply_final', chat_id: chatId, message_id: messageId });
        if (turnLifecycle) {
          broadcast({ type: 'turn_end', chat_id: chatId, turn_id: turnId, user_message_id: userMsgId,
                      outcome: 'success', replied: true, active_turns: 0 });
        }
        chat.messages.push({
          role: 'assistant',
          content: replyText,
          message_id: messageId,
          parley_id: messageId,
          timestamp: Date.now() / 1000,
        });
        chat.lastActiveAt = Date.now();
      }, 50);
      }
    }
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, message_id: `mock-${envelopeId + 1}` }),
    });
  });

  // GET /api/parley/stream — persistent SSE forwarded to the
  // in-process http.Server above. Playwright's `route.continue({ url })`
  // re-issues the request to the new URL and pipes the response body
  // back to the page, including streamed chunks. That gives us a real
  // long-lived SSE channel: `pushReply` / `pushSessionChanged` write
  // straight to `streamSubs` and the PWA sees them immediately, no
  // EventSource-reconnect hop required.
  await page.route(/\/api\/parley\/stream(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (streamRefused) return route.abort('connectionrefused');
    if (streamOutage || streamOnlyOutage) {
      // Non-200 makes the EventSource fail HARD (readyState CLOSED, no
      // native retry) — that's what flips proxyClient's connected=false.
      // A network abort would leave it in the CONNECTING retry loop with
      // connected stuck true, which is a different failure shape.
      return route.fulfill({ status: 503, contentType: 'text/plain', body: 'mock stream outage' });
    }
    if (streamConnectDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, streamConnectDelayMs));
    }
    const lastEventId = route.request().headers()['last-event-id'] ?? new URL(route.request().url()).searchParams.get('last_event_id');
    // Forward Last-Event-Id as a query param too — some Playwright
    // versions strip the header when overriding `url`.
    const target = lastEventId
      ? `${sseUrl}?lastEventId=${encodeURIComponent(lastEventId)}`
      : sseUrl;
    await route.continue({ url: target });
  });

  // GET /config — minimal config so the PWA doesn't 404. Anchor to
  // origin-root with a regex; a glob like `**/config` also matches
  // `/api/parley/config`, which silently turned settings.load() into
  // a no-op (the runtime-config payload has no `settings` field) — every
  // mocked-backend test was reading DEFAULTS for every yaml-backed key.
  // What the mock agent declares (audit phase 2). null = legacy upstream
  // (the PWA probes per feature); scenarios narrow it via mock.setCapabilities.
  let capabilities = { extensions: ['responses', 'events', 'liveness', 'conversations', 'search', 'gateway', 'settings', 'commands', 'jobs',
    'health', 'integrations', 'models', 'upload', 'push', 'unread', 'pins', 'activity', 'questions', 'user-settings', 'capabilities', 'background'],
    turn_lifecycle: false, timestamp_units: 's', agent: { name: 'mock' } };
  await page.route(/^https?:\/\/[^/]+\/config(\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        gwToken: 'mock-token',
        appName: 'Parley',
        appSubtitle: 'Agent Portal',
        themePrimary: '',
        backend: 'proxy-client',
        agent: { capabilities },
      }),
    });
  });

  // /api/parley/settings/* — agent-declared settings extension.
  // Tests configure schema via mock.setSettingsSchema([...]). null
  // schema = agent doesn't implement extension (route returns 404),
  // matching the contract for opt-out agents.
  let settingsSchema = null;            // null | SettingDef[]
  /** Records the most recent /api/parley/settings/{id} POST so
   *  tests can assert the body shape forwarded matches what they
   *  expected. */
  let lastSettingsPost = null;
  // /api/parley/health* — health extension (Settings › Health).
  let health = null;                     // null | HealthCheck[]
  let lastHealthRun = null;
  // Integrations flows (phase 2): catalog + actions → flows the PWA polls.
  // A flow stays `waiting` until the scenario settles it (mock.settleFlow)
  // or `flowAutoSettleMs` elapses — the mock stands in for the provider.
  let catalog = null;                    // null | CatalogEntry[]
  const flows = new Map();               // flow_id → flow
  const flowLog = [];                    // what the PWA started: {kind, item_id|provider, env, origin}
  let flowAutoSettleMs = 0;
  let route_fulfill_json = null;
  const jsonOk = (body, status = 200) => route_fulfill_json(body, status);
  await page.route(/.*\/api\/parley\/health(?:\/.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    route_fulfill_json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const notSupported = () => route.fulfill({ status: 404, contentType: 'application/json',
      body: JSON.stringify({ error: { message: 'agent does not implement /v1/health' } }) });
    if (health === null) return notSupported();
    if (method === 'GET' && /\/health\/?$/.test(url.pathname)) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ object: 'list', data: health }) });
      return;
    }
    const mkFlow = (kind, extra) => {
      const flow = { flow_id: `flow-${flows.size + 1}`, kind, status: 'waiting', created_at: Date.now(), ...extra };
      flows.set(flow.flow_id, flow);
      if (flowAutoSettleMs > 0) setTimeout(() => { if (flow.status === 'waiting') { flow.status = 'done'; flow.message = 'Signed in.'; } }, flowAutoSettleMs);
      return flow;
    };
    if (method === 'GET' && /\/health\/catalog\/?$/.test(url.pathname)) {
      if (catalog === null) return notSupported();
      return jsonOk({ object: 'list', data: catalog });
    }
    const add = url.pathname.match(/\/health\/catalog\/([^/]+)\/add$/);
    if (add && method === 'POST') {
      if (catalog === null) return notSupported();
      const provider = decodeURIComponent(add[1]);
      const entry = catalog.find((c) => c.provider === provider);
      if (!entry) return jsonOk({ error: { message: `no catalog entry '${provider}'` } }, 404);
      let body = {}; try { body = route.request().postDataJSON() || {}; } catch {}
      const missing = (entry.fields || []).filter((f) => f.required !== false && !(body.env || {})[f.id]).map((f) => f.id);
      if (missing.length) return jsonOk({ error: { message: `missing: ${missing.join(', ')}` } }, 400);
      flowLog.push({ kind: 'install', provider, env: body.env || {}, origin: body.origin });
      // The generic "by URL" entry names the server itself (env.name) and, in
      // the mock, always lands on a server that asks for a sign-in.
      const byUrl = entry.setup === 'url';
      const name = byUrl ? String((body.env || {}).name || '') : provider;
      const needsSignin = byUrl || entry.setup === 'oauth';
      const flow = mkFlow('install', { item_id: `int-mcp-${name}`, message: 'Installing…' });
      // The mock agent "installs" at once: the item appears on the next list.
      if (!byUrl) entry.installed = true;
      health.push({ id: `int-mcp-${name}`, name, worst: needsSignin ? 'WARN' : 'UNKNOWN', last_run_at: null,
        report: needsSignin ? 'no OAuth token — press Connect to sign in' : 'installed · not tested yet',
        can_run: true, counts: { fail: 0, warn: needsSignin ? 1 : 0, ok: 0 },
        integration: { kind: 'mcp', provider: name, connected: needsSignin ? false : true,
          actions: [...(needsSignin ? [{ id: 'connect', label: 'Connect', flow: 'oauth' }] : []),
            { id: 'remove', label: 'Remove', flow: 'confirm', danger: true, message: 'Remove this MCP server from the agent?' }] } });
      flow.status = 'done';
      flow.message = byUrl ? `'${name}' added. It asks for a sign-in: press Connect on its row.`
        : `'${provider}' installed. ${needsSignin ? 'Press Connect to sign in.' : 'Press Test to check it.'}`;
      return jsonOk(flow, 202);
    }
    if (method === 'POST' && /\/health\/custom$/.test(url.pathname)) {
      let body = {}; try { body = route.request().postDataJSON() || {}; } catch {}
      if (!/^[a-z0-9_-]{1,20}$/.test(body.name || '')) return jsonOk({ error: { message: 'name must be 1–20 chars of a-z, 0-9, - or _' } }, 400);
      flowLog.push({ kind: 'custom', spec: body });
      const item = { id: `int-custom-${body.name}`, name: body.label || body.name, worst: 'UNKNOWN', last_run_at: null,
        report: body.status_command ? `status check: ${body.status_command}\nnot tested yet — press Test` : 'status check: none configured', can_run: !!body.status_command,
        counts: { fail: 0, warn: 0, ok: 0 }, integration: { kind: 'custom', provider: body.name, connected: null, description: body.description || '', setup_markdown: body.setup_markdown || '',
          actions: [{ id: 'remove', label: 'Remove', flow: 'confirm', danger: true, message: 'Remove this integration from the registry?' }] } };
      health.push(item);
      return jsonOk(item, 201);
    }
    const flowGet = url.pathname.match(/\/health\/flows\/([^/]+)$/);
    if (flowGet && method === 'GET') {
      const f = flows.get(decodeURIComponent(flowGet[1]));
      return f ? jsonOk(f) : jsonOk({ error: { message: 'flow not found' } }, 404);
    }
    const flowCancel = url.pathname.match(/\/health\/flows\/([^/]+)\/cancel$/);
    if (flowCancel && method === 'POST') {
      const f = flows.get(decodeURIComponent(flowCancel[1]));
      if (f && f.status === 'waiting') { f.status = 'cancelled'; f.error = 'Cancelled by user'; }
      return jsonOk({ ok: true, status: f ? f.status : 'expired' });
    }
    const action = url.pathname.match(/\/health\/([^/]+)\/actions\/([^/]+)$/);
    if (action && method === 'POST') {
      const id = decodeURIComponent(action[1]); const act = decodeURIComponent(action[2]);
      const c = health.find((x) => x.id === id);
      if (!c) return jsonOk({ error: { message: 'no such integration' } }, 404);
      let body = {}; try { body = route.request().postDataJSON() || {}; } catch {}
      const declared = (c.integration?.actions || []).find((a) => a.id === act);
      if (!declared) return jsonOk({ error: { message: `'${act}' is not available for this integration` } }, 400);
      flowLog.push({ kind: declared.flow, item_id: id, action: act, origin: body.origin });
      if (declared.flow === 'oauth') {
        const flow = mkFlow('oauth', { item_id: id, authorization_url: `https://provider.example/authorize?client_id=mock&state=st-${flows.size + 1}` });
        return jsonOk(flow, 202);
      }
      if (declared.flow === 'confirm' && act === 'remove') {
        health.splice(health.indexOf(c), 1);
        return jsonOk({ flow_id: null, kind: 'confirm', status: 'done', message: `'${c.name}' removed.` });
      }
      return jsonOk({ error: { message: 'unsupported flow' } }, 400);
    }
    const m = url.pathname.match(/\/health\/([^/]+)\/run$/);
    if (m && method === 'POST') {
      const id = decodeURIComponent(m[1]); lastHealthRun = id;
      const c = health.find((x) => x.id === id);
      if (!c) { await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { message: 'no such check' } }) }); return; }
      Object.assign(c, { worst: 'OK', report: '✅ mock health — later — 0 FAIL · 0 WARN · 1 OK\nOK   all — good', counts: { fail: 0, warn: 0, ok: 1 }, last_run_at: new Date().toISOString() });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(c) });
      return;
    }
    return route.fallback();
  });

  // /api/parley/jobs* — scheduled-jobs extension (Settings › Cron).
  // Tests configure via mock.setJobs([...]); null = agent has no
  // scheduler (404, section shows "not supported").
  let jobs = null;                       // null | JobDef[]
  let lastJobPost = null;                // { id, action: 'update'|'run', body }
  let lastBulkModelPost = null;          // { model } — POST /api/parley/jobs/model
  let jobsExtras = {};                   // extra payload fields (e.g. failure_groups), merged as-is
  let jobsListCount = 0;                 // GET /api/parley/jobs served
  let settingsSchemaCount = 0;           // GET /api/parley/settings/schema served
  let settingsSchemaDelayMs = 0;         // hold the schema response (a slow catalog fetch)
  let jobsListDelayMs = 0;               // hold GET /jobs; the body is the state at request time
  // Run feedback (2026-09-12): per-job run views + console lines. A POST
  // …/run mints a running run on the job (job.last_run) and records the
  // note; tests advance it with mock.finishJobRun() which also pushes the
  // `job_run` stream envelope the PWA's live row listens for.
  const jobRuns = new Map();             // jobId → RunView[] (newest first)
  const jobConsoles = new Map();         // jobId → ConsoleLine[]
  let runSeq = 0;
  let defaultModel = 'gpt-6-astra';      // moves when a bulk model post names a real model
  const modelOptions = [
    { value: '', label: `Follow default (${defaultModel})`, group: 'Default' },
    { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', group: 'OpenAI Codex' },
    // A second real option so a smoke can pick one, dismiss the fleet-change
    // confirm, and prove nothing was written (2026-09-08 incident).
    { value: 'openrouter/decoy-model', label: 'openrouter/decoy-model', group: 'OpenRouter' },
  ];
  const jobsPayload = () => ({
    object: 'list', data: jobs,
    options: {
      deliver: [
        { value: 'origin', label: 'Origin chat', group: 'Routing' },
        { value: 'local', label: 'Save only', group: 'Routing' },
        { value: 'parley:chat-press', label: 'Press radar chat', group: 'Parley chats' },
      ],
      model: [{ ...modelOptions[0], label: `Follow default (${defaultModel})` }, ...modelOptions.slice(1)],
    },
    default_model: defaultModel,
    ...jobsExtras,
  });
  await page.route(/.*\/api\/parley\/jobs(?:\/.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const notSupported = () => route.fulfill({ status: 404, contentType: 'application/json',
      body: JSON.stringify({ error: { message: 'agent does not implement /v1/jobs' } }) });
    if (method === 'GET' && /\/jobs\/?$/.test(url.pathname)) {
      jobsListCount++;
      if (jobs === null) return notSupported();
      if (jobsListDelayMs > 0) {
        const snapshot = JSON.stringify(jobsPayload());   // what the agent knew when asked
        await new Promise((r) => setTimeout(r, jobsListDelayMs));
        await route.fulfill({ status: 200, contentType: 'application/json', body: snapshot });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(jobsPayload()) });
      return;
    }
    // Must match BEFORE the generic /jobs/{id} regex below — "model" is a
    // syntactically valid job id too (mirrors server.ts's route ordering).
    if (method === 'POST' && /\/jobs\/model\/?$/.test(url.pathname)) {
      if (jobs === null) return notSupported();
      let body = {};
      try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
      lastBulkModelPost = { model: body.model };
      defaultModel = body.model || 'gpt-6-astra';
      for (const j of jobs) { j.model = ''; j.provider = ''; }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(jobsPayload()) });
      return;
    }
    // Run detail + console: /jobs/{id}/runs/{runId}[/console]
    const rm = url.pathname.match(/\/jobs\/([^/]+)\/runs\/([^/]+)(\/console)?$/);
    if (rm && method === 'GET') {
      const jid = decodeURIComponent(rm[1]); const rid = decodeURIComponent(rm[2]);
      if (jobs === null) return notSupported();
      const run = (jobRuns.get(jid) || []).find((r) => r.id === rid);
      if (!run) { await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { message: 'no such run' } }) }); return; }
      if (rm[3]) {
        const after = parseInt(url.searchParams.get('after') || '0', 10) || 0;
        const lines = (jobConsoles.get(jid) || []).filter((l) => l.id > after);
        const done = run.status !== 'queued' && run.status !== 'running';
        await route.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify({ lines, next_after: lines.length ? lines[lines.length - 1].id : after, done, session_id: `mock-console-${rid}` }) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(run) });
      return;
    }
    const m = url.pathname.match(/\/jobs\/([^/]+)(\/run|\/runs)?$/);
    if (!m) return route.fallback();
    const id = decodeURIComponent(m[1]);
    if (jobs === null) return notSupported();
    const job = jobs.find((j) => j.id === id);
    if (m[2] === '/runs') {
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ object: 'list', data: (jobRuns.get(id) || []).slice(0, 10) }) });
      return;
    }
    if (method === 'DELETE' && !m[2]) {
      lastJobPost = { id, action: 'delete', body: null };
      if (!job) { await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { message: 'no such job' } }) }); return; }
      jobs = jobs.filter((j) => j.id !== id);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ deleted: true, id }) });
      return;
    }
    let body = {};
    try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
    lastJobPost = { id, action: m[2] === '/run' ? 'run' : 'update', body };
    if (!job) {
      await route.fulfill({ status: 404, contentType: 'application/json',
        body: JSON.stringify({ error: { type: 'not_found', message: 'no such job' } }) });
      return;
    }
    if (m[2] === '/run') {
      // Already running → 409, like the agent.
      if (job.last_run && (job.last_run.status === 'queued' || job.last_run.status === 'running')) {
        await route.fulfill({ status: 409, contentType: 'application/json',
          body: JSON.stringify({ error: { type: 'conflict', message: 'already running' } }) });
        return;
      }
      runSeq += 1;
      const run = {
        id: `run-${runSeq}`, job_id: id, status: 'running', source: 'manual',
        note: typeof body.note === 'string' && body.note ? body.note : null,
        model: job.model || defaultModel, started_at: new Date().toISOString(), finished_at: null,
        duration_ms: 0, error: null, delivery: { status: 'pending', error: null }, console: true,
      };
      jobRuns.set(id, [run, ...(jobRuns.get(id) || [])]);
      job.last_run = run;
      job.enabled = true; job.state = 'scheduled';
    } else {
      Object.assign(job, body);
      if (typeof body.enabled === 'boolean') job.state = body.enabled ? 'scheduled' : 'paused';
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(job) });
  });

  // /api/parley/usage, /skills, /skills/file, /memory — Settings › Usage,
  // Skills and Memory. All null (404, "not supported") until a scenario
  // configures them: setUsage(fn(days) → report), setSkills([...]),
  // setAgentFiles({'memory:<id>'|'skill:<name>': {content, editable?, …}}).
  // A save is compare-and-swap on the sha256 of the content, like the agent's.
  let usageFor = null;                   // null | (days) => UsageReport
  const usageRequests = [];              // every `days` asked for, in order
  let skills = null;                     // null | Skill[]
  let agentFiles = null;                 // null | Map<key, file>
  const agentFileWrites = [];            // { key, body, status }
  const fileHash = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
  const fileView = (key, f) => {
    const [kind, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    return {
      object: 'agent_file', kind, id, name: kind === 'memory' ? (f.name || `${id.toUpperCase()}.md`) : id, file: 'SKILL.md',
      label: f.label, description: f.description, source: f.source || (kind === 'skill' ? 'user' : undefined),
      editable: f.editable !== false, read_only_reason: f.editable === false ? (f.read_only_reason || 'Ships with hermes and is replaced on update.') : null,
      content: f.content, hash: fileHash(f.content), size: f.content.length, path: f.path || `~/.hermes/${kind}/${id}`,
      modified_at: f.modified_at ?? 1797000000, char_count: f.content.length, char_limit: kind === 'memory' ? (f.char_limit ?? 2200) : undefined,
      exists: true, max_bytes: 262144,
    };
  };
  const jsonReply = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route(/.*\/api\/parley\/usage(?:\?.*)?$/, async (route) => {
    if (usageFor === null) return jsonReply(route, 404, { error: { message: 'agent does not implement /v1/usage' } });
    const days = Number(new URL(route.request().url()).searchParams.get('days') || '30');
    usageRequests.push(days);
    return jsonReply(route, 200, usageFor(days));
  });
  await page.route(/.*\/api\/parley\/(?:skills|memory)(?:[/?].*)?$/, async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const path = url.pathname.replace(/^.*\/api\/parley/, '');
    if (path === '/skills') {
      if (skills === null) return jsonReply(route, 404, { error: { message: 'agent does not implement /v1/skills' } });
      return jsonReply(route, 200, { object: 'list', data: skills });
    }
    if (agentFiles === null) return jsonReply(route, 404, { error: { message: 'agent has no such files' } });
    if (path === '/memory') {
      const data = [...agentFiles].filter(([k]) => k.startsWith('memory:')).map(([k, f]) => {
        const { content, hash, ...row } = fileView(k, f);
        return row;
      });
      return jsonReply(route, 200, { object: 'list', data });
    }
    const key = path === '/skills/file' ? `skill:${url.searchParams.get('name')}` : `memory:${decodeURIComponent(path.slice('/memory/'.length))}`;
    const file = agentFiles.get(key);
    if (!file) return jsonReply(route, 404, { error: { type: 'not_found', message: 'no such file' } });
    if (method === 'PUT') {
      let body = {};
      try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
      const refuse = (status, type, message, extra = {}) => {
        agentFileWrites.push({ key, body, status });
        return jsonReply(route, status, { error: { type, message }, ...extra });
      };
      if (file.editable === false) return refuse(403, 'read_only', `${key.split(':')[1]} is read-only.`);
      if (body.base_hash !== fileHash(file.content)) {
        return refuse(409, 'conflict', 'changed elsewhere since you opened it', { hash: fileHash(file.content) });
      }
      file.content = String(body.content);
      file.modified_at = Math.floor(Date.now() / 1000);
      agentFileWrites.push({ key, body, status: 200 });
    }
    return jsonReply(route, 200, fileView(key, file));
  });

  await page.route(/.*\/api\/parley\/settings(?:\/.*)?/, async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (method === 'GET' && url.pathname.endsWith('/settings/schema')) {
      settingsSchemaCount++;
      if (settingsSchemaDelayMs > 0) await new Promise((r) => setTimeout(r, settingsSchemaDelayMs));
      if (settingsSchema === null) {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'settings not supported' } }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ object: 'list', data: settingsSchema }),
      });
      return;
    }
    const m = method === 'POST' && url.pathname.match(/\/settings\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      let body;
      try { body = JSON.parse(route.request().postData() || '{}'); }
      catch { body = {}; }
      lastSettingsPost = { id, body };
      if (settingsSchema === null) {
        await route.fulfill({ status: 404, contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'settings not supported' } }) });
        return;
      }
      const def = settingsSchema.find((s) => s.id === id);
      if (!def) {
        await route.fulfill({ status: 404, contentType: 'application/json',
          body: JSON.stringify({ error: { message: `unknown setting: ${id}` } }) });
        return;
      }
      const value = body?.value;
      if (def.type === 'enum') {
        const ok = (def.options ?? []).some((o) => o.value === value);
        if (!ok) {
          await route.fulfill({ status: 400, contentType: 'application/json',
            body: JSON.stringify({ error: { message: `value not in options[]: ${JSON.stringify(value)}` } }) });
          return;
        }
      }
      def.value = value;
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify(def) });
      return;
    }
    return route.fallback();
  });

  // /api/parley/commands — slash-command catalog. Tests configure
  // via mock.setCommandsCatalog([...]). null = upstream agent doesn't
  // implement the extension (route returns 404), matching the
  // contract for opt-out agents. Default is null so existing smokes
  // see a no-op slashCommands module.
  let commandsCatalog = null;        // null | CommandDef[]
  await page.route(/.*\/api\/parley\/commands(\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (commandsCatalog === null) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'commands not supported' } }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ object: 'list', data: commandsCatalog }),
    });
  });

  // GET /api/keyterms — empty list, harmless.
  await page.route('**/api/keyterms', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([]),
    });
  });

  // ── Server-driven unread state (SSOT after the 2026-05 refactor) ──
  //
  // Real plugin owns unread_state in parley.db; the proxy forwards
  // /api/parley/notifications/{unread,seen,mark} to /v1/unread/*.
  // Mock mirrors that surface here so tests can drive the badge flow
  // through the same code paths the PWA uses in production.
  //
  // Auto-bumping: pushEnvelope() detects `notification` and
  // `reply_final` envelopes and increments the per-chat unread count
  // (mimics what the plugin's responses-handler does when an
  // assistant row lands). POST /notifications/seen clears the count
  // for one chat. The PWA's 1500ms debounced refresh picks up the
  // new state on its next fetch.
  const unreadByChat = new Map();   // chat_id → unread_count
  const markedUnread = new Set();   // chat_ids with sticky-unread
  const lastReadByChat = new Map(); // chat_id → read pointer (unix s), set by mark from_ts
  // Artificial GET /notifications/unread latency. SNAPSHOT-THEN-DELIVER
  // (unlike sessionsDelayMs, which delays before computing): the body is
  // computed at request time and delivered after the hold, so a mutation
  // landing mid-flight makes the held response genuinely STALE — the
  // exact race the badge stale-snapshot guard must discard. Delaying
  // first would deliver fresh state and mask the revert under test.
  let unreadDelayMs = 0;
  function bumpUnread(chatId) {
    if (!chatId) return;
    unreadByChat.set(chatId, (unreadByChat.get(chatId) || 0) + 1);
  }
  function clearUnreadFor(chatId) {
    unreadByChat.delete(chatId);
    markedUnread.delete(chatId);
    lastReadByChat.delete(chatId);
  }
  await page.route(/.*\/api\/parley\/notifications\/unread$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const out = [];
    const seen = new Set();
    for (const [cid, n] of unreadByChat) {
      out.push({ chat_id: cid, unread_count: n, marked_unread: markedUnread.has(cid), last_read_at: lastReadByChat.get(cid) ?? null });
      seen.add(cid);
    }
    for (const cid of markedUnread) {
      if (!seen.has(cid)) out.push({ chat_id: cid, unread_count: 0, marked_unread: true, last_read_at: lastReadByChat.get(cid) ?? null });
    }
    // Body is fully computed above — the hold only delays DELIVERY.
    if (unreadDelayMs > 0) {
      await new Promise((r) => setTimeout(r, unreadDelayMs));
    }
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ chats: out, total: out.reduce((a, c) => a + Math.max(c.unread_count, c.marked_unread ? 1 : 0), 0) }),
    });
  });
  await page.route(/.*\/api\/parley\/notifications\/seen$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    let body; try { body = JSON.parse(route.request().postData() || '{}'); }
    catch { body = {}; }
    if (body.chat_id) clearUnreadFor(body.chat_id);
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route(/.*\/api\/parley\/notifications\/mark$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    let body; try { body = JSON.parse(route.request().postData() || '{}'); }
    catch { body = {}; }
    if (body.chat_id) {
      if (body.marked === true) markedUnread.add(body.chat_id);
      else markedUnread.delete(body.chat_id);
      // "Mark unread from here" (plugin parity: pointer = from_ts - 1 ms).
      if (body.marked === true && typeof body.from_ts === 'number') lastReadByChat.set(body.chat_id, body.from_ts - 0.001);
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  // ── Notification prefs + mutes isolation (push-prefs incident,
  // 2026-07-25) ──
  //
  // These endpoints write through the live proxy into the REAL
  // parley.db (push_prefs / push_mutes) — the only notifications
  // routes with durable server state that mocked smokes could
  // corrupt. Serve them from in-memory state so no mocked scenario
  // can EVER touch production push prefs, no matter what UI it
  // clicks. Shape mirrors the proxy's preferences response
  // (prefs.ts DEFAULT_PREFS + normalizePluginPrefs).
  const pushPrefs = {
    quiet_hours: { enabled: false, start: '22:00', end: '07:00' },
    kinds: { agent_reply: true, cron: true, approval: true },
  };
  await page.route(/.*\/api\/parley\/notifications\/preferences$/, async (route) => {
    const method = route.request().method();
    if (method === 'POST') {
      let body; try { body = JSON.parse(route.request().postData() || '{}'); }
      catch { body = {}; }
      if (body.quiet_hours && typeof body.quiet_hours === 'object') {
        Object.assign(pushPrefs.quiet_hours, body.quiet_hours);
      }
      if (body.kinds && typeof body.kinds === 'object') {
        Object.assign(pushPrefs.kinds, body.kinds);
      }
    } else if (method !== 'GET') {
      return route.fallback();
    }
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify(pushPrefs),
    });
  });
  const mutedChats = new Set();
  await page.route(/.*\/api\/parley\/notifications\/mutes$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ muted_chats: Array.from(mutedChats) }),
    });
  });
  await page.route(/.*\/api\/parley\/notifications\/mute$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    let body; try { body = JSON.parse(route.request().postData() || '{}'); }
    catch { body = {}; }
    if (body.chat_id) {
      if (body.muted) mutedChats.add(body.chat_id);
      else mutedChats.delete(body.chat_id);
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  // ── Server-driven pin state (SSOT after the 2026-05 refactor) ──
  //
  // Real plugin owns the `pins` table in parley.db; the proxy
  // forwards /api/parley/pins/* to /v1/pins/*. Mock mirrors that
  // surface here so tests that use pinMessage() / unpinMessage() drive
  // the real server-roundtrip code paths.
  const pinsByKey = new Map();  // `${chatId}|${msgId}` → pin record
  const pkey = (cid, mid) => `${cid}|${mid}`;
  await page.route(/.*\/api\/parley\/pins(\?.*)?$/, async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      const out = Array.from(pinsByKey.values()).sort((a, b) => b.pinnedAt - a.pinnedAt);
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ pins: out }),
      });
      return;
    }
    if (method === 'POST') {
      let body; try { body = JSON.parse(route.request().postData() || '{}'); }
      catch { body = {}; }
      const { chat_id, msg_id, role, text, timestamp } = body;
      if (chat_id && msg_id) {
        pinsByKey.set(pkey(chat_id, msg_id), {
          chatId: chat_id, msgId: msg_id,
          role: role || 'user',
          text: text || '',
          timestamp: typeof timestamp === 'number' ? timestamp : Date.now(),
          pinnedAt: Date.now(),
        });
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
      return;
    }
    return route.fallback();
  });
  await page.route(/.*\/api\/parley\/pins\/[^/]+\/[^/]+$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const url = new URL(route.request().url());
    const m = url.pathname.match(/\/pins\/([^/]+)\/([^/]+)$/);
    if (m) {
      const cid = decodeURIComponent(m[1]);
      const mid = decodeURIComponent(m[2]);
      pinsByKey.delete(pkey(cid, mid));
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"removed":true}' });
  });

  // ── Synced user settings (parley.db user_settings) ──
  //
  // Real plugin owns the `user_settings` table; the proxy forwards
  // GET/PUT /api/parley/prefs/<key> to /v1/user-settings. Mock keys
  // a Map by setting name so cross-device sync tests (e.g. STT
  // key-terms) drive the same server-roundtrip path the PWA uses.
  //
  // Mirrors the post-incident (2026-07-31 keyterms clobber) contract:
  //   - GET carries an explicit `missing` flag (a missing key is NOT
  //     the same as a transient failure) plus the row's `updated_at`.
  //   - PUT honors an optional `base_updated_at` compare-and-swap:
  //     absent = LWW (old clients); null = "row must not exist";
  //     number = must equal the row's current updated_at, else 409
  //     with the current {value, updated_at}.
  //   - `prefsReadOutage` fails per-key GETs with 503 while leaving
  //     PUTs working — the exact incident shape (flaky cellular read,
  //     adoption write then lands). setPrefsReadOutage() flips it.
  const userSettingsByKey = new Map();
  const userSettingsMeta = new Map(); // key → updated_at (CAS token)
  let prefsReadOutage = false;
  let prefsClock = 1_000; // deterministic, strictly-increasing updated_at
  const stampUserSetting = (key, value) => {
    prefsClock += 1;
    userSettingsByKey.set(key, value);
    userSettingsMeta.set(key, prefsClock);
    return prefsClock;
  };
  await page.route(/.*\/api\/parley\/prefs\/[^/]+$/, async (route) => {
    const method = route.request().method();
    const url = new URL(route.request().url());
    const m = url.pathname.match(/\/prefs\/([^/]+)$/);
    const key = m ? decodeURIComponent(m[1]) : '';
    if (method === 'GET') {
      if (prefsReadOutage) {
        await route.fulfill({
          status: 503, contentType: 'application/json',
          body: '{"error":"upstream_unavailable"}',
        });
        return;
      }
      const missing = !userSettingsByKey.has(key);
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          key,
          value: missing ? null : userSettingsByKey.get(key),
          missing,
          updated_at: missing ? null : userSettingsMeta.get(key),
        }),
      });
      return;
    }
    if (method === 'PUT') {
      let body; try { body = JSON.parse(route.request().postData() || '{}'); }
      catch { body = {}; }
      if (body && typeof body === 'object'
          && Object.prototype.hasOwnProperty.call(body, 'base_updated_at')) {
        const current = userSettingsMeta.has(key) ? userSettingsMeta.get(key) : null;
        if (body.base_updated_at !== current) {
          await route.fulfill({
            status: 409, contentType: 'application/json',
            body: JSON.stringify({
              error: 'conflict', key,
              value: userSettingsByKey.has(key) ? userSettingsByKey.get(key) : null,
              updated_at: current,
            }),
          });
          return;
        }
      }
      const ts = stampUserSetting(key, body?.value ?? null);
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, key, value: userSettingsByKey.get(key), updated_at: ts }),
      });
      return;
    }
    return route.fallback();
  });

  // Bare list: GET /api/parley/prefs → {settings:{key:value,…}} for every
  // key the PWA has written this session. settings.ts load() reads this first
  // (DB-as-source-of-truth) and only seeds-forward from /config for keys it
  // doesn't find here. Disjoint from the per-key regex above (no trailing
  // /<key> segment). The Map is fresh-empty per scenario, so absent a seed
  // the PWA naturally backfills synced values from the real-server YAML.
  await page.route(/.*\/api\/parley\/prefs(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        settings: Object.fromEntries(userSettingsByKey),
        updated_at: Object.fromEntries(userSettingsMeta),
      }),
    });
  });

  // POST /api/parley/background/stop — record the chat; 404 when nothing
  // runs there (as the plugin answers), else ok.
  await page.route(/.*\/api\/parley\/background\/stop$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    let body = {};
    try { body = JSON.parse(route.request().postData() || '{}'); } catch { /* bad body */ }
    const chatId = typeof body.chat_id === 'string' ? body.chat_id : '';
    if (!chatId) return route.fulfill({ status: 400, json: { error: 'invalid_request' } });
    backgroundStops.push(chatId);
    const units = backgroundByChat.get(chatId) || [];
    if (!units.length) return route.fulfill({ status: 404, json: { ok: false, error: 'nothing_running', stopped: 0, units: [] } });
    await route.fulfill({ status: 200, json: { ok: true, stopped: units.length, units: units.map((u) => u.id), chat_id: chatId } });
  });

  // ── Server-driven Activity state (SSOT after the right-drawer tray) ──
  const activityById = new Map();
  const normalizeActivity = (item) => ({
    id: item.id,
    chatId: item.chatId ?? item.chat_id ?? null,
    kind: item.kind || 'notification',
    title: item.title || 'Notification',
    body: item.body || '',
    createdAt: item.createdAt ?? item.created_at ?? (Date.now() / 1000),
    urgent: item.urgent === true,
    read: item.read === true,
    messageId: item.messageId ?? item.message_id ?? null,
    resolved: item.resolved ?? null,
  });
  await page.route(/.*\/api\/parley\/activity(\?.*)?$/, async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      const out = Array.from(activityById.values()).sort((a, b) => {
        const au = a.kind === 'approval' && !a.resolved ? 1 : 0;
        const bu = b.kind === 'approval' && !b.resolved ? 1 : 0;
        if (au !== bu) return bu - au;
        return b.createdAt - a.createdAt;
      });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: out }) });
      return;
    }
    if (method === 'POST') {
      let body; try { body = JSON.parse(route.request().postData() || '{}'); }
      catch { body = {}; }
      if (body?.id) activityById.set(body.id, normalizeActivity(body));
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
      return;
    }
    return route.fallback();
  });
  await page.route(/.*\/api\/parley\/activity\/resolve$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    let body; try { body = JSON.parse(route.request().postData() || '{}'); }
    catch { body = {}; }
    const item = body?.id ? activityById.get(body.id) : null;
    if (item) activityById.set(body.id, { ...item, read: true, resolved: body.resolution || 'dismissed' });
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route(/.*\/api\/parley\/activity\/seen$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    let body; try { body = JSON.parse(route.request().postData() || '{}'); }
    catch { body = {}; }
    const chatId = body?.chat_id ?? body?.chatId ?? null;
    for (const [id, item] of Array.from(activityById.entries())) {
      if (body?.all === true || (chatId && item.chatId === chatId)) {
        activityById.set(id, { ...item, read: true });
      }
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route(/.*\/api\/parley\/activity\/clear$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    for (const [id, item] of Array.from(activityById.entries())) {
      if (item.kind === 'approval' && !item.resolved) continue;
      activityById.delete(id);
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route(/.*\/api\/parley\/activity\/[^/]+$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const url = new URL(route.request().url());
    const id = decodeURIComponent(url.pathname.split('/').pop() || '');
    const removed = activityById.delete(id);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, removed }) });
  });

  return {
    /** Add a synthetic chat to the mock's in-memory state. The PWA
     *  drawer will list it; clicking it returns the canned messages.
     *  Use `??` for `title` so callers can pre-seed an empty-string
     *  title (untitled-chat scenarios), which `||` would otherwise
     *  swap for the "Mock chat" default. */
    addChat(chatId, opts = {}) {
      chats.set(chatId, {
        chatId,
        source: opts.source || 'parley',
        title: opts.title ?? 'Mock chat',
        messages: opts.messages || [],
        lastActiveAt: opts.lastActiveAt || Date.now(),
        // Space-joined raw hermes session ids (mirrors the plugin's
        // session_ids metadata) — session-id filter tests set this.
        sessionIds: opts.sessionIds || '',
        turnCount: opts.turnCount,
        toolCount: opts.toolCount,
      });
    },
    /** Push a reply envelope as if the agent generated it. The active
     *  stream subscriber will receive it on its next reconnect.
     *  `messageId` lets the test pin a stable id — useful for
     *  cross-path dedup tests where history's `id` must match the
     *  envelope's `message_id`. Defaults to a fresh synthetic id. */
    /** Stream a reply as N cumulative reply_delta envelopes at
     *  `intervalMs` cadence, then reply_final — mirrors real hermes
     *  streaming (deltas carry cumulativeText, edit:true upstream).
     *  Returns a promise that resolves after reply_final. */
    async streamReply(chatId, fullText, { chunks = 8, intervalMs = 150, messageId } = {}) {
      const id = messageId || `mock-msg-${envelopeId + 1}${idEpochTag()}`;
      const step = Math.ceil(fullText.length / chunks);
      for (let i = 1; i <= chunks; i++) {
        broadcast({
          type: 'reply_delta', chat_id: chatId,
          text: fullText.slice(0, Math.min(i * step, fullText.length)),
          message_id: id,
        });
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      broadcast({ type: 'reply_final', chat_id: chatId, message_id: id });
      const chat = chats.get(chatId);
      if (chat) {
        chat.messages.push({
          role: 'assistant', content: fullText, message_id: id,
          parley_id: id, timestamp: Date.now() / 1000,
        });
      }
      return id;
    },
    pushReply(chatId, text, messageId) {
      const id = messageId || `mock-msg-${envelopeId + 1}${idEpochTag()}`;
      broadcast({ type: 'reply_delta', chat_id: chatId, text, message_id: id });
      broadcast({ type: 'reply_final', chat_id: chatId, message_id: id });
      // Persist to chat.messages so the next /messages fetch includes
      // the reply — mirrors real hermes' post-turn append_to_transcript
      // which writes assistant messages to state.db after reply_final.
      // Without this, a test that switches away after pushReply and
      // back again finds the reply gone from the cache + server,
      // looking like the PWA dropped it (false-positive vs the real
      // behavior where the reply IS persisted by then).
      const chat = chats.get(chatId);
      if (chat) {
        chat.messages.push({
          role: 'assistant',
          content: text,
          message_id: id,
          parley_id: id,
          timestamp: Date.now() / 1000,
        });
        chat.lastActiveAt = Date.now();
      }
    },
    /** Push a session_changed envelope (e.g. for title-update tests).
     *  Also updates the in-memory chat's title to match — mimics what
     *  real hermes does (state.db title column updated alongside the
     *  envelope), so the next listSessions response carries the new
     *  title and the drawer's refresh catches up. */
    pushSessionChanged(chatId, title, sessionId = `mock-${chatId}`) {
      const chat = chats.get(chatId);
      if (chat) chat.title = title;
      broadcast({ type: 'session_changed', chat_id: chatId, session_id: sessionId, title });
    },
    /** Generic escape hatch — broadcast an arbitrary envelope onto the
     *  SSE channel. Smokes that need to exercise envelope shapes the
     *  built-in helpers don't cover (tool_call, tool_result, custom
     *  notification kinds) call this directly. The envelope must
     *  include a `type` field; `chat_id` is also required by the PWA's
     *  router.
     *
     *  Side effect: `notification` and `reply_final` envelopes also
     *  bump the per-chat unread counter (mirrors the plugin's
     *  responses-handler write into `unread_state` when an assistant
     *  row lands). The PWA reads this state via the
     *  /api/parley/notifications/unread route mocked above. */
    /** The synced drafts as the proxy would hold them: {chatId: {text, updatedAt, by}}. */
    getDrafts() { return JSON.parse(JSON.stringify(draftsState.drafts)); },
    /** Another device edits a chat's draft (updatedAt defaults to now). */
    setRemoteDraft(chatId, text, opts = {}) { return mergeDraft(chatId, { text, updatedAt: opts.updatedAt ?? Date.now(), by: opts.by || 'other-device' }); },
    pushEnvelope(env) {
      if (env && (env.type === 'notification' || env.type === 'reply_final')) {
        bumpUnread(env.chat_id);
      }
      // Background work: the plugin lists the same units on the drawer rows.
      if (env && env.type === 'background' && env._replay !== true) {
        if (Array.isArray(env.units) && env.units.length) backgroundByChat.set(env.chat_id, env.units);
        else backgroundByChat.delete(env.chat_id);
      }
      // Docs shelf: mirror the proxy's doc_show content cache.
      if (env && env.type === 'doc_show' && typeof env.content === 'string') {
        const id = docIdFor(typeof env.path === 'string' ? env.path : undefined, env.title || 'Document');
        docCache.set(id, { id, title: env.title || 'Document', content: env.content, format: env.format || 'text',
          path: env.path, chat_id: env.chat_id, source: env.source, capture_id: env.capture_id, displayed_at: env.displayed_at,
          // As the proxy's cache: the card of the showing it was written from.
          ...(env.artifact_id ? { artifact_id: env.artifact_id, artifact_chat_id: env.chat_id } : {}) });
      }
      // Live-call lines: the real proxy fans `live_rows` out only after the
      // agent's store appended them, so a later /messages page carries them.
      if (env && env.type === 'live_rows' && Array.isArray(env.rows) && env._replay !== true) {
        const chat = chats.get(env.chat_id);
        if (chat) {
          for (const r of env.rows) {
            if (chat.messages.some((m) => m.parley_id === r.parley_id)) continue;
            chat.messages.push({ role: r.role, kind: 'live', origin: 'live', content: r.content,
              parley_id: r.parley_id, timestamp: r.created_at });
          }
        }
      }
      // Artifact cards: the real proxy writes the card ROW before it fans
      // the envelope out, so a later /messages page carries it. Mirror
      // that for both envelopes that announce a card.
      if (env && env.type === 'doc_show' && env.artifact_id && env._replay !== true) {
        const meeting = env.source === 'capture';
        mirrorArtifactRow(env.chat_id, env.artifact_id, env.artifact_new === true, {
          doc_id: env.doc_id || docIdFor(typeof env.path === 'string' ? env.path : undefined, env.title || 'Document'),
          title: String(env.title || 'Document').replace(/\s*\(live\)\s*$/i, ''), format: env.format || 'text',
          ...(env.path ? { path: env.path } : {}), ...(env.source ? { source: env.source } : {}),
          ...(env.capture_id ? { capture_id: env.capture_id } : {}), ...(typeof env.live === 'boolean' ? { live: env.live } : {}),
        }, (meeting && env.started_at) || env.displayed_at || Date.now());
      }
      if (env && env.type === 'capture_changed' && env.kind === 'artifact' && env.artifact_id) {
        const cap = env.capture || {};
        const cause = env.artifact_cause;
        if (cause === 'removed') dropArtifactRow(env.chat_id, env.artifact_id);
        else {
          if (cause === 'moved' && env.previous_chat_id) dropArtifactRow(env.previous_chat_id, env.artifact_id);
          mirrorArtifactRow(env.chat_id, env.artifact_id, cause !== 'updated', {
            title: cap.title || 'Meeting', format: 'markdown', source: 'capture', capture_id: cap.id,
            live: cap.status === 'recording' || cap.status === 'transcribing',
          }, cap.started_at || Date.now());
        }
      }
      // Tool-row durability (opt-in): mirror hermes persisting the
      // turn's tool activity so the post-final durable refresh carries
      // it (see persistToolRows comment). Append BEFORE broadcasting so
      // a subsequent /messages fetch is coherent.
      if (persistToolRows && env && (env.type === 'tool_call' || env.type === 'tool_result') && env.chat_id) {
        const chat = chats.get(env.chat_id);
        if (chat) {
          const baseTs = Date.now() / 1000 + (toolPersistSeq++) * 0.001;
          if (env.type === 'tool_call') {
            chat.messages.push({
              role: 'assistant', content: '',
              tool_calls: JSON.stringify([{
                id: env.call_id, call_id: env.call_id, type: 'function',
                function: { name: env.tool_name, arguments: JSON.stringify(env.args || {}) },
              }]),
              timestamp: baseTs,
            });
          } else {
            chat.messages.push({
              role: 'tool',
              content: typeof env.result === 'string' ? env.result : JSON.stringify(env.result ?? { ok: true }),
              tool_call_id: env.call_id,
              timestamp: baseTs,
            });
          }
        }
      }
      broadcast(env);
      // Mirror what the real plugin does on a DELETE: remove from
      // server-side state so subsequent /sessions list fetches don't
      // bring the row back. Tests that simulate a "remote delete" can
      // just push the envelope; the mock keeps state coherent.
      if (env && env.type === 'conversation_deleted' && env.chat_id) {
        chats.delete(env.chat_id);
        clearUnreadFor(env.chat_id);
      }
    },
    /** Simulate an SSE disconnect + network outage (see the streamOutage
     *  block comment above for the exact per-endpoint behavior). While
     *  on, the PWA's isConnected() goes false — the state whose gates
     *  the offline-first smokes exercise. Turn off, then dispatch a
     *  window 'online' event in-page to reconnect (the CLOSED
     *  EventSource never retries on its own). */
    setStreamOutage(on) {
      streamOutage = !!on;
      if (streamOutage) {
        // Kill live subscribers so the drop is immediate: the client's
        // EventSource sees the stream die, retries (retry: 200), hits
        // the 503 above, and hard-fails → connected=false within ms.
        for (const sub of streamSubs) { try { sub.end(); } catch {} }
        streamSubs.clear();
        for (const sock of openSockets) { try { sock.destroy(); } catch {} }
      }
    },
    /** Meeting capture: flip the mocked segment endpoint into a 503
     *  outage (and back) — exercises the client uploader's durable
     *  retry path. `getCaptures()` exposes the mock's manifests for
     *  assertions (segment acks, marks, stop state). */
    /** Stream-only outage: the SSE endpoint 503s (connected=false) while
     *  /messages, /transcribe, /sessions… keep answering. Models a link
     *  that carries short requests but cannot hold a long-lived stream. */
    setStreamOnlyOutage(on) {
      streamOnlyOutage = !!on;
      if (streamOnlyOutage) {
        for (const sub of streamSubs) { try { sub.end(); } catch {} }
        streamSubs.clear();
        for (const sock of openSockets) { try { sock.destroy(); } catch {} }
      }
    },
    /** Stream endpoint REFUSES connections (process down, no HTTP answer):
     *  live subscribers are cut and the EventSource keeps retrying natively. */
    setStreamRefused(on) {
      streamRefused = !!on;
      if (streamRefused) {
        for (const sub of streamSubs) { try { sub.end(); } catch {} }
        streamSubs.clear();
        for (const sock of openSockets) { try { sock.destroy(); } catch {} }
      }
    },
    /** A NEW server process behind the stream: empty replay ring and the id
     *  counter restarts at 0 (proxy ids are process-local, stream.ts `lastId`).
     *  Pass keepIds:true to model a restart that preserves them. Live
     *  subscribers are cut, as a process exit would. */
    restartStreamServer({ keepIds = false } = {}) {
      for (const sub of streamSubs) { try { sub.end(); } catch {} }
      streamSubs.clear();
      for (const sock of openSockets) { try { sock.destroy(); } catch {} }
      bootSeq++;
      if (!keepIds) { recent.length = 0; envelopeId = 0; evictedThroughId = 0; idsWereReset = true; }
    },
    setCaptureOutage(on) { captureOutage = !!on; },
    /** No network at all for the capture API (requests abort). */
    setCaptureOffline(on) { captureOffline = !!on; },
    getCaptures() { return Array.from(captures.values()); },
    /** POSTs to the retired /captures/{id}/marks route. */
    markPosts() { return markPosts; },
    /** Docs shelf sync: the mock's shelf record; `setDocShelf` plays the
     *  OTHER device (replaces the record, bumps the version, broadcasts
     *  doc_shelf_changed). `seedDoc` puts content in the doc cache so a
     *  shelf entry this device never received can be opened. */
    getDocShelf() { return JSON.parse(JSON.stringify(docShelf)); },
    setDocShelf(state) {
      const docs = {};
      for (const d of (Array.isArray(state.docs) ? state.docs : Object.values(state.docs || {}))) docs[d.id] = { updatedAt: Date.now(), format: 'text', ...d };
      const order = (state.order || Object.keys(docs)).filter((id) => docs[id]);
      docShelf = { version: docShelf.version + 1, updatedAt: Date.now(), by: state.by || 'other-device', order, docs };
      broadcast({ type: 'doc_shelf_changed', chat_id: 'parley:docs', version: docShelf.version, by: docShelf.by });
      return JSON.parse(JSON.stringify(docShelf));
    },
    seedDoc(doc) {
      const id = doc.id || docIdFor(doc.path, doc.title);
      docCache.set(id, { format: 'markdown', ...doc, id });
      return id;
    },
    docIdFor,
    /** Force a capture into a terminal state SERVER-SIDE without the
     *  client doing it — models the stale-heal sweep failing a recording
     *  the client still believes in (incident 2026-08-27). */
    setCaptureStatus(id, status, extra = {}) {
      const cap = captures.get(id);
      if (!cap) throw new Error(`mock: unknown capture ${id}`);
      cap.status = status;
      Object.assign(cap, extra);
      return { ...cap };
    },
    /** Lifecycle calls in arrival order ({action, id, body?}) — lets
     *  smokes assert e.g. "DELETE was never called" (postmortem
     *  regression: startup failure must abort-start, not delete). */
    getCaptureLifecycle() { return captureLifecycle.slice(); },
    /** Script the mocked GET /captures/{id}/audio reply for a seeded
     *  capture: `{ status, error }` → JSON error body (what the real
     *  endpoint returns for 409/410/500), or `{ status, contentType,
     *  body }` for a raw reply. */
    setCaptureAudio(id, audio) {
      const cap = captures.get(id);
      if (cap) cap.audio = audio;
    },
    /** Pre-seed a (finished) capture linked to a chat — feeds the
     *  drawer's has-recording filter + row badges via the GET list
     *  above. Call from MOCK_SETUP so the boot-time meetingsIndex
     *  fetch sees it. */
    /** false = answer GET /captures like a server from before live calls
     *  were left out of it (every kind). */
    setCaptureListFiltersKinds(on) { captureListFiltersKinds = !!on; },
    addCapture(chatId, opts = {}) {
      const id = opts.id || `cap_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      captures.set(id, {
        id,
        title: opts.title || `${opts.kind === 'live-call' ? 'Live call' : 'Meeting'} ${new Date().toISOString().slice(0, 10)}`,
        linked_chat: chatId || null,
        kind: opts.kind === 'live-call' ? 'live-call' : 'meeting',
        diarize: false,
        status: opts.status || 'complete',
        started_at: opts.startedAt || Date.now() - 60_000,
        ended_at: opts.endedAt ?? Date.now() - 30_000,
        // Legacy: recordings made before the mark button was removed.
        ...(Array.isArray(opts.marks) ? { marks: opts.marks } : {}),
        speakers: {},
        segments: opts.segments || [{ seq: 0, bytes: 1024 }],
        // Served by the mocked GET /captures/{id}/transcript (stale-doc
        // reconcile). Omit for "no transcript ever landed" → 404 there.
        ...(typeof opts.transcript === 'string' ? { transcript: opts.transcript } : {}),
        ...(typeof opts.transcript_path === 'string' ? { transcript_path: opts.transcript_path } : {}),
        // A live call's player (callPlayer.ts): length, frames and its lines.
        ...(typeof opts.durationMs === 'number' ? { duration_ms: opts.durationMs } : {}),
        ...(typeof opts.frameCount === 'number' ? { frame_count: opts.frameCount } : {}),
        ...(Array.isArray(opts.lines) ? { lines: opts.lines } : {}),
        // Seeding a TOMBSTONE (status:'discarded') carries the discard
        // bookkeeping a real /discard writes: discarded_at drives the
        // Recently-Deleted UI's "Deleted 2h ago", pre_discard_status is
        // the /restore target hint. Without these a seeded tombstone
        // would restore to a shape no real capture can reach.
        ...(opts.status === 'discarded' ? {
          discarded_at: opts.discardedAt ?? Date.now() - 3_600_000,
          pre_discard_status: opts.preDiscardStatus || 'complete',
        } : {}),
      });
      return id;
    },
    /** Test escape hatch: set raw unread state. Use this when a test
     *  needs to simulate the plugin having pre-existing unread (e.g.
     *  cross-device scenarios where another device left mark-unread). */
    setUnread(chatId, count) {
      if (count > 0) unreadByChat.set(chatId, count);
      else unreadByChat.delete(chatId);
    },
    setMarkedUnread(chatId, marked) {
      if (marked) markedUnread.add(chatId);
      else markedUnread.delete(chatId);
    },
    clearUnread(chatId) { clearUnreadFor(chatId); },
    getUnreadState() {
      return { byChat: new Map(unreadByChat), marked: new Set(markedUnread), lastRead: new Map(lastReadByChat) };
    },
    /** Hold GET /notifications/unread responses open for `ms`,
     *  snapshot-then-deliver (see unreadDelayMs above) — stages the
     *  stale-refresh-vs-optimistic-mutation race deterministically.
     *  In-flight holds keep the delay they captured at request time;
     *  pass 0 to make subsequent GETs instant. */
    setUnreadDelay(ms) {
      unreadDelayMs = typeof ms === 'number' && ms > 0 ? ms : 0;
    },
    /** Test escape hatch: seed a pin directly in the mock's server-
     *  side store. Use this when a test wants to verify cross-device
     *  hydration (pre-existing pins from another device) without
     *  going through the PWA's POST path. */
    seedPin(chatId, msgId, opts = {}) {
      pinsByKey.set(pkey(chatId, msgId), {
        chatId, msgId,
        role: opts.role || 'user',
        text: opts.text || '',
        timestamp: opts.timestamp || Date.now(),
        pinnedAt: opts.pinnedAt || Date.now(),
      });
    },
    getPinState() { return new Map(pinsByKey); },
    /** Test escape hatch: seed a synced user setting directly in the
     *  mock's server store (simulates a value saved on another device).
     *  Use for cross-device sync scenarios like STT key-terms. Stamps
     *  an updated_at like a real write so CAS-aware clients get a
     *  coherent base. */
    seedUserSetting(key, value) { stampUserSetting(key, value); },
    getUserSetting(key) {
      return userSettingsByKey.has(key) ? userSettingsByKey.get(key) : null;
    },
    /** Fail per-key GET /api/parley/prefs/<key> with 503 while on;
     *  PUTs keep working. This is the 2026-07-31 incident's network
     *  shape (flaky cellular: the read times out, the write that a
     *  buggy client fires right after still lands). The bare-list GET
     *  stays up so settings boot is unaffected. */
    setPrefsReadOutage(on) { prefsReadOutage = !!on; },
    getUserSettingsState() { return new Map(userSettingsByKey); },
    seedActivity(item) {
      if (item?.id) activityById.set(item.id, normalizeActivity(item));
    },
    activityItems() {
      return Array.from(activityById.values());
    },
    /** Switch the mock to the hermes plugin's turn_start/turn_end
     *  lifecycle (see `turnLifecycle` above). Call from MOCK_SETUP. */
    setTurnLifecycle(on) { turnLifecycle = !!on; },
    /** Background work for a chat, as the plugin reports it: pushes a
     *  `background` envelope (full state; [] clears) and lists the units
     *  on the chat's sessions row. opts: { ts, ttl_s, silent } — silent
     *  updates the list only (a late joiner's view, no envelope). */
    setBackground(chatId, units, opts = {}) {
      if (opts.silent) {
        if (units && units.length) backgroundByChat.set(chatId, units); else backgroundByChat.delete(chatId);
        return;
      }
      this.pushEnvelope({ type: 'background', chat_id: chatId, ts: opts.ts ?? Date.now() / 1000,
        ttl_s: opts.ttl_s ?? 45, units: units || [] });
    },
    /** chat ids the PWA asked to stop (POST /api/parley/background/stop). */
    getBackgroundStops() { return backgroundStops.slice(); },
    /** Seed per-message marks the items page reports (a reload's view). */
    setTurnAcks(chatId, acks) { acksByChat.set(chatId, { ...(acks || {}) }); },
    /** Force the items endpoint's `turnActive` for a chat (null = back
     *  to inferred). Models the plugin's authoritative live-turn flag. */
    setTurnActive(chatId, active) {
      if (active === null || active === undefined) turnActiveByChat.delete(chatId);
      else turnActiveByChat.set(chatId, !!active);
    },
    /** Set the inflight envelope list for a chat. The next
     *  /api/parley/sessions/<chatId>/messages GET will include
     *  these as the `inflight` field, mirroring the real proxy's
     *  in-memory inflight cache. Pass `null` or an empty array to
     *  clear. Tests use this to simulate the "switch-back during
     *  in-flight turn" scenario without needing the real proxy.
     */
    setInflight(chatId, envelopes) {
      if (!envelopes || envelopes.length === 0) {
        inflightByChat.delete(chatId);
      } else {
        inflightByChat.set(chatId, envelopes);
      }
    },
    /** Suppress the auto-reply on POST /messages. Tests that drive
     *  envelopes by hand (label-transition state machines, manual
     *  reply timing) call setAutoReplyEnabled(false). The
     *  user_message broadcast still fires (cross-device dedup
     *  expects it); the typing + reply envelopes do not. */
    /** Script the reply text for the next messages: fn(text, chatId) → string, or null for the echo. */
    setReplier(fn) { replier = typeof fn === 'function' ? fn : null; },
    setAutoReplyEnabled(enabled) {
      autoReplyEnabled = !!enabled;
    },
    /** Suppress the user_message envelope echo on POST. Use when a
     *  test needs to prove the PWA renders the user bubble via its
     *  own optimistic upsert path, without an envelope arriving from
     *  the server to mask the failure. Has no effect when
     *  autoReplyEnabled is true (that path doesn't gate on the flag
     *  — it always emits the full envelope sequence). */
    setSuppressUserMessageBroadcast(enabled) {
      suppressUserMessageBroadcast = !!enabled;
    },
    /** Toggle the in-flight persistence semantics. Default `false`
     *  (legacy: chats are visible in /sessions immediately on POST).
     *  Set `true` for tests that need to mirror real hermes behavior
     *  where first_user_message is absent until reply_final lands. */
    setPostTurnPersistence(enabled) {
      postTurnPersistence = !!enabled;
    },
    /** Opt into durable tool-row persistence (see persistToolRows). */
    setPersistToolRows(enabled) {
      persistToolRows = !!enabled;
    },
    /** Cap the FIRST /messages page to at most N messages (default
     *  unlimited). Used by load-earlier-history.mjs to force pagination
     *  in a small fixture without seeding 200+ messages. The cap only
     *  applies to requests without a `?before=` cursor — older pages
     *  use whatever limit the PWA's loadEarlier path sends. Pass null
     *  to clear. */
    setHistoryFirstPageLimit(n) {
      historyFirstPageLimit = typeof n === 'number' && n > 0 ? n : null;
    },
    /** Tool-output preview cap for /messages pages (0 = never cut). */
    setToolPreviewChars(n) { toolPreviewChars = typeof n === 'number' && n > 0 ? n : Infinity; },
    /** Rows served cut on a page, and full-row fetches seen. */
    toolOutputStats() { return { truncatedServed: truncatedServed.slice(), fullRowFetches: fullRowFetches.slice() }; },
    setMessageDelay(chatId, ms) {
      if (!chatId) return;
      if (typeof ms === 'number' && ms > 0) messageDelays.set(chatId, ms);
      else messageDelays.delete(chatId);
    },
    /** Tell every connected stream client its cursor predates the replay
     *  ring (#204 `replay_gap`): proxyClient marks a reconcile owed and
     *  refetches the on-screen transcript — the same path a long
     *  foreground gap takes, without a fake clock. Not recorded in
     *  `recent` (the real server emits it per-connection, un-numbered). */
    emitReplayGap(reason = 'test') {
      const frame = `event: replay_gap\ndata: ${JSON.stringify({ reason })}\n\n`;
      for (const sub of streamSubs) { try { sub.write(frame); } catch {} }
    },
    setSessionsFailure(status = 503) {
      sessionsFailStatus = status > 0 ? status : 0;
    },
    /** Hold the /sessions LIST response open for `ms` — simulates the
     *  slow-list window where a single-flight refresh is in flight and
     *  drawer paints must NOT wait for it. */
    /** Advance a job's latest run: patch = {status, error, delivery, duration_ms}.
     *  Pushes the `job_run` envelope so the PWA's live row updates without
     *  a reload. */
    finishJobRun(jobId, patch = {}) {
      const job = (jobs || []).find((j) => j.id === jobId);
      const run = job?.last_run;
      if (!job || !run) throw new Error(`finishJobRun: no active run for ${jobId}`);
      Object.assign(run, { status: 'succeeded', finished_at: new Date().toISOString(),
        delivery: { status: 'delivered', error: null }, duration_ms: 69_000 }, patch);
      this.pushEnvelope({ type: 'job_run', chat_id: job.origin?.chat_id || 'cron', job_id: jobId,
        job_name: job.name, run: { ...run } });
    },
    /** Seed console lines for a job's runs: [{id, ts, kind, text}]. */
    setJobConsole(jobId, lines) { jobConsoles.set(jobId, lines.slice()); },
    /** Seed run history (newest first) for a job. */
    setJobRuns(jobId, runsList) { jobRuns.set(jobId, runsList.slice()); },
    /** Artificial latency for /search responses whose query contains
     *  `substr` (case-insensitive). Pass ms=0 to clear. Lets a test
     *  make an EARLIER query's answer land AFTER a later one. */
    setSearchDelay(substr, ms) {
      if (ms > 0) searchDelays.set(substr, ms); else searchDelays.delete(substr);
    },
    /** Force /search to fail with `status` (0 = healthy). */
    setSearchFailStatus(status) { searchFailStatus = status | 0; },
    /** Every q the PWA sent to /search, in arrival order. */
    getSearchQueries() { return searchQueries.slice(); },
    setSessionsDelay(ms) {
      sessionsDelayMs = typeof ms === 'number' && ms > 0 ? ms : 0;
    },
    /** Hold the SSE open-handshake for `ms` — simulates the slow/retrying
     *  radio that delays onStatus(connected) and therefore the whole boot
     *  landing, while the drawer is already painted and tappable. */
    setStreamConnectDelay(ms) {
      streamConnectDelayMs = typeof ms === 'number' && ms > 0 ? ms : 0;
    },
    setMessageFailure(chatId, status = 503) {
      if (!chatId) return;
      if (status > 0) messageFailStatus.set(chatId, status);
      else messageFailStatus.delete(chatId);
    },
    /** Fail the NEXT /messages fetch for this chat, then serve normally. */
    failMessagesOnce(chatId, status = 503) {
      messageFailOnce.set(chatId, status);
    },
    /** Configure the /v1/settings/schema response. Pass null to
     *  declare the agent doesn't implement the extension (route
     *  returns 404). The handler also recognizes POST /settings/{id}
     *  with an enum-validation pass; getLastSettingsPost() returns
     *  what the PWA most recently sent. */
    /** Health checks served at /api/parley/health (null = 404). */
    /** Agent capabilities on /config (null = legacy upstream, PWA probes per feature). */
    setCapabilities(c) { capabilities = c; },
    /** Setup surface. `setSetup({ needs_setup: true })` = a blank box with
     *  the standard options and no speech provider; pass `chat` / `options`
     *  to override, and `speech: {…}` for the audio bridge's state (see
     *  setSpeech above: connected, restart_required, save_needs_restart,
     *  bridge_down). `setSetup(null)` = an agent with no setup surface and
     *  Deepgram connected (the default). */
    setSetup(doc) {
      setupFlows.clear(); setupLog.length = 0;
      if (doc === null) {
        setupDoc = { needs_setup: false, source: 'none', chat: null, options: [] };
        setSpeech({ connected: true });
        return;
      }
      const needs = doc.needs_setup === true;
      setSpeech(doc.speech || {});
      setupDoc = {
        needs_setup: needs, source: 'agent',
        chat: doc.chat || (needs ? { status: 'missing' } : { status: 'ready', provider: 'openai-codex', provider_label: 'ChatGPT', model: 'gpt-6-astra' }),
        options: doc.options || MOCK_SETUP_OPTIONS,
      };
    },
    /** The Parley box's memory part of the setup document: `fn()` returns it
     *  (scripts/smoke/setup-wizard-memory.mjs memoryState); null = not a box. */
    setMemory(fn) { memoryPart = fn; },
    /** What the next live-voice "Test connection" finds (null = the bridge did not run it). */
    setLiveTest(answer, delayMs = 0) { liveTestAnswer = answer; liveTestDelayMs = delayMs; },
    /** How often the app asked what speech can do. */
    getSpeechEffectiveRequests() { return speechEffectiveRequests.length; },
    /** The audio bridge restarts: it now runs what the env file says. */
    restartAudio() { bridge.running = { ...bridge.file }; bridge.fallbackPending = false; },
    /** Names (never values) of what a speech save wrote. */
    getSpeechEnvNames() { return Object.keys(bridge.file).sort(); },
    getSpeechEnv(name) { return /KEY/.test(name) ? (bridge.file[name] ? '(set)' : undefined) : bridge.file[name]; },
    getSetup() { return JSON.parse(JSON.stringify({ ...setupDoc, speech: speechNow().view })); },
    /** Requests the PWA made to the setup surface (field NAMES only). */
    getSetupLog() { return setupLog.slice(); },
    getSetupFlows() { return [...setupFlows.values()].map(({ model, ...f }) => f); },
    setSetupVerifyMs(ms) { setupVerifyMs = ms; },
    /** Settle the newest waiting (device-code) flow, as the provider would. */
    settleSetupFlow(status = 'done', extra = {}) {
      const f = [...setupFlows.values()].reverse().find((x) => x.status === 'waiting');
      if (!f) return null;
      if (status === 'done') setupConnected(f, f.model || 'gpt-6-astra');
      else Object.assign(f, { status, error: extra.error || 'Login failed: access was denied', updated_at: Date.now() / 1000 });
      return f;
    },
    setHealth(list) { health = list; lastHealthRun = null; },
    getLastHealthRun() { return lastHealthRun; },
    /** Addable integrations served at /api/parley/health/catalog (null = 404). */
    setCatalog(list) { catalog = list; },
    /** Flows the PWA started (actions / catalog adds), oldest first. */
    getFlowLog() { return flowLog.slice(); },
    getFlows() { return [...flows.values()]; },
    /** Settle the most recent waiting flow the way the provider would. On
     *  `done` for an oauth flow, the item flips to connected + OK. */
    settleFlow(status = 'done', extra = {}) {
      const f = [...flows.values()].reverse().find((x) => x.status === 'waiting');
      if (!f) return null;
      Object.assign(f, { status }, status === 'done' ? { message: 'Signed in.' } : { error: extra.error || 'Provider refused' }, extra);
      if (status === 'done' && f.kind === 'oauth' && health) {
        const c = health.find((x) => x.id === f.item_id);
        if (c) Object.assign(c, { worst: 'OK', last_run_at: new Date().toISOString(), report: 'connected · 3 tool(s)\nOK   search\nOK   fetch\nOK   update',
          counts: { fail: 0, warn: 0, ok: 1 }, integration: { ...c.integration, connected: true, actions: [{ id: 'connect', label: 'Reconnect', flow: 'oauth' }] } });
      }
      return f;
    },
    setFlowAutoSettle(ms) { flowAutoSettleMs = ms; },
    /** Usage served at /api/parley/usage: a function of `days` (null = 404). */
    setUsage(fn) { usageFor = fn; usageRequests.length = 0; },
    getUsageRequests() { return [...usageRequests]; },
    /** Skills served at /api/parley/skills (null = 404). */
    setSkills(list) { skills = list; },
    /** Agent text files: {'memory:<id>' | 'skill:<name>': {content, editable?, label?, …}} (null = 404). */
    setAgentFiles(files) { agentFiles = files ? new Map(Object.entries(files)) : null; agentFileWrites.length = 0; },
    /** Change a file behind the page's back (the agent wrote a memory; another tab saved). */
    changeAgentFile(key, content) { const f = agentFiles?.get(key); if (f) f.content = content; },
    getAgentFile(key) { return agentFiles?.get(key) ?? null; },
    getAgentFileWrites() { return [...agentFileWrites]; },
    /** Scheduled jobs served at /api/parley/jobs (null = 404). */
    setJobs(list) { jobs = list; lastJobPost = null; lastBulkModelPost = null; defaultModel = 'gpt-6-astra'; jobsExtras = {}; },
    /** Extra /api/parley/jobs payload fields the agent computes (e.g.
     *  `failure_groups`); replaced wholesale, served on the next GET. */
    setJobsExtras(extras) { jobsExtras = { ...(extras || {}) }; },
    /** How many times the PWA fetched the jobs list / the settings schema. */
    getJobsListCount() { return jobsListCount; },
    getSettingsSchemaCount() { return settingsSchemaCount; },
    /** Delay every settings-schema response by `ms` (0 = none). */
    setSettingsSchemaDelay(ms) { settingsSchemaDelayMs = ms > 0 ? ms : 0; },
    /** Delay GET /jobs by `ms`, answering with the state at request time (a stale read). */
    setJobsListDelay(ms) { jobsListDelayMs = ms > 0 ? ms : 0; },
    getLastJobPost() { return lastJobPost; },
    /** Most recent POST /api/parley/jobs/model ("model for all jobs"). */
    getLastBulkModelPost() { return lastBulkModelPost; },
    setSettingsSchema(schema) {
      settingsSchema = schema;
      lastSettingsPost = null;
    },
    getLastSettingsPost() { return lastSettingsPost; },
    /** Configure /api/parley/commands. Pass null to declare the
     *  agent doesn't implement the extension (route returns 404).
     *  Each entry is a CommandDef from
     *  proxy/parley/upstream.ts — { name, description, category,
     *  aliases, args_hint, subcommands }. */
    setCommandsCatalog(catalog) { commandsCatalog = catalog; },

    /** Inspect/snapshot. */
    chatCount() { return chats.size; },
    listChats() { return Array.from(chats.values()); },
    getChat(chatId) { return chats.get(chatId); },
    /** Tear down the in-process SSE server. Call from the runner's
     *  cleanup so we don't leak ports between scenarios. */
    async close() {
      // Close active SSE responses + sockets first so server.close()
      // resolves immediately instead of waiting for the keep-alive
      // timeout to drain.
      for (const sub of streamSubs) {
        try { sub.end(); } catch {}
      }
      streamSubs.clear();
      for (const sock of openSockets) {
        try { sock.destroy(); } catch {}
      }
      openSockets.clear();
      await new Promise((resolve) => sseServer.close(() => resolve()));
    },
  };
}
