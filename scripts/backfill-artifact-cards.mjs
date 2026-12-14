#!/usr/bin/env node
// Give meetings recorded before transcript cards existed their card
// (docs/ARTIFACTS.md): one card per finished meeting that has a linked
// chat and a transcript, in that chat, at the time the meeting started.
//
//   node scripts/backfill-artifact-cards.mjs                    # DRY RUN: what it would create
//   node scripts/backfill-artifact-cards.mjs --apply            # create them
//   node scripts/backfill-artifact-cards.mjs --since 2026-11-01 # only meetings started on/after
//   node scripts/backfill-artifact-cards.mjs --limit 5          # at most 5 cards this run
//   node scripts/backfill-artifact-cards.mjs --proxy http://127.0.0.1:3001
//
// It writes nothing itself and opens no database. It asks the RUNNING
// proxy (POST /api/parley/captures/backfill-artifacts, local callers
// only), which is the only writer of cards and makes each one through
// the same call a live recording uses. Running it twice creates nothing
// new. Discarded and failed meetings, meetings still running, and
// meetings with no chat or no transcript are skipped and listed.
//
// Proxy: --proxy, else $PARLEY_URL, else http://127.0.0.1:$PORT (3001).
// Exit 0 = done, 1 = the agent could not be asked for some meetings
// (nothing was written for those; run it again), 2 = could not run.
import { pathToFileURL } from 'node:url';

const USAGE = 'usage: backfill-artifact-cards.mjs [--dry-run | --apply] [--limit N] [--since <date>] [--proxy <url>]';

export function parseArgs(argv) {
  const out = { apply: false, dryRun: false, limit: undefined, since: undefined, proxy: undefined, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${a} needs a value`);
      return argv[i];
    };
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--limit') {
      const v = value();
      if (!/^\d+$/.test(v)) throw new Error(`--limit must be a whole number, got: ${v}`);
      out.limit = Number(v);
    } else if (a === '--since') {
      const v = value();
      const t = Date.parse(v);
      if (!Number.isFinite(t)) throw new Error(`--since is not a date: ${v}`);
      out.since = t;
    } else if (a === '--proxy') out.proxy = value();
    else throw new Error(`unknown argument: ${a}`);
  }
  if (out.apply && out.dryRun) throw new Error('--apply and --dry-run together: pick one');
  return out;
}

const when = (ms) => (ms ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z` : '?');

const LABEL = {
  created: 'created',
  restored: 'created',
  would_create: 'would create',
  exists: 'has a card',
  unavailable: 'NOT ASKED',
};

/** Run the tool. Returns the exit code; prints through `log`. `fetchImpl`
 *  and `env` are injectable for the tests. */
export async function run(argv, { fetchImpl = fetch, log = console.log, env = process.env } = {}) {
  let args;
  try { args = parseArgs(argv); } catch (e) { log(`${e.message}\n${USAGE}`); return 2; }
  if (args.help) { log(USAGE); return 0; }
  const base = String(args.proxy || env.PARLEY_URL || `http://127.0.0.1:${env.PORT || 3001}`).replace(/\/+$/, '');

  let health;
  try {
    const r = await fetchImpl(`${base}/health`);
    health = await r.json();
  } catch (e) {
    log(`no Parley proxy answering at ${base} (${e?.cause?.code || e?.message || e}). Nothing was done.`);
    return 2;
  }
  const home = health?.data_home === 'live' ? 'LIVE (the real install)' : health?.data_home === 'isolated' ? 'isolated (a sandbox)' : 'unknown';
  log(`proxy:     ${base}`);
  log(`data home: ${home}`);
  log(args.apply
    ? 'mode:      APPLY — creating the missing transcript cards'
    : 'mode:      DRY RUN — nothing is written (pass --apply to create the cards)');

  let body;
  try {
    const r = await fetchImpl(`${base}/api/parley/captures/backfill-artifacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apply: args.apply,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.since !== undefined ? { since: args.since } : {}),
      }),
    });
    body = await r.json().catch(() => null);
    if (!r.ok || !body || body.ok !== true) {
      const why = body?.error || `HTTP ${r.status}`;
      log(r.status === 404
        ? `the proxy at ${base} does not have the backfill route (older build?). Nothing was done.`
        : `the proxy refused: ${why}. Nothing was done.`);
      return 2;
    }
  } catch (e) {
    log(`the request to ${base} failed (${e?.message || e}). Run it again; it never creates a card twice.`);
    return 2;
  }
  // The proxy says what it did, not what was asked for.
  if (body.dry_run === args.apply) {
    log(`the proxy answered with dry_run=${body.dry_run} for an ${args.apply ? 'apply' : 'dry-run'} request — stopping.`);
    return 2;
  }
  log(`captures:  ${body.captures_dir}`);
  if (args.since !== undefined) log(`since:     ${when(args.since)}`);
  if (args.limit !== undefined) log(`limit:     ${args.limit}`);
  log('');

  const rows = Array.isArray(body.rows) ? body.rows : [];
  const skippedBy = {};
  const tally = { created: 0, would_create: 0, exists: 0, skipped: 0, unavailable: 0, other: 0 };
  for (const r of rows) {
    let label = LABEL[r.cause];
    if (r.cause === 'skipped') {
      label = `skipped: ${String(r.reason || '?').replace(/_/g, ' ')}`;
      skippedBy[r.reason || '?'] = (skippedBy[r.reason || '?'] || 0) + 1;
      tally.skipped += 1;
    } else if (r.cause === 'created' || r.cause === 'restored') tally.created += 1;
    else if (r.cause in tally) tally[r.cause] += 1;
    else { tally.other += 1; label = `unexpected: ${r.cause}`; }
    const chat = r.linked_chat ? `chat ${String(r.linked_chat).slice(0, 8)}` : 'no chat';
    log(`${label.padEnd(22)} ${when(r.started_at)}  ${r.title || '(untitled)'}  ·  ${chat}  [${r.id}]${r.artifact_id ? `  ${r.artifact_id}` : ''}`);
  }
  if (rows.length) log('');
  const skips = Object.entries(skippedBy).map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`).join(', ');
  const made = args.apply ? `${tally.created} created` : `${tally.would_create} would be created`;
  log(`summary: ${rows.length} meetings · ${made} · ${tally.exists} already have a card · ${tally.skipped} skipped${skips ? ` (${skips})` : ''}`
    + (tally.unavailable ? ` · ${tally.unavailable} NOT ASKED (the agent did not answer — nothing written for them)` : '')
    + (tally.other ? ` · ${tally.other} unexpected` : '')
    + (args.apply ? '' : ' · dry run, nothing written'));
  return tally.unavailable || tally.other ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await run(process.argv.slice(2)));
}
