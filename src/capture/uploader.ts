// Serial segment uploader — drains the durable segmentStore buffer to
// POST /api/parley/captures/{id}/segments/{seq} (capture plan §3.2),
// and, since meeting mode went offline-first (2026-10-05), everything
// else the server has to be told about a capture that was started with
// no network: the create itself, activation, marks, the deferred stop.
//
// Contract with the server (proxy/parley/capture.ts):
//   * exactly-once by construction: the IDB copy is deleted only on a
//     2xx ack; a re-send after a lost ack gets `duplicate: true` and
//     acks again (same sha) — still safe to delete.
//   * 5xx / 429 / network errors are TRANSIENT → exponential backoff,
//     retry forever (queue.ts idiom — the meeting outlives the outage).
//   * Quarantine refused segments locally. Only a coded checksum
//     failure warrants bounded retries. A ledgered 404 re-registers.
//
// Deferred stop: once a ledgered capture has `stopRequested` and no
// segment of it is left in the buffer, `POST /stop` is sent and the row
// is dropped. The server's own stale-heal would complete it eventually,
// but an explicit stop runs the transcription pipeline NOW.
//
// Serial on purpose: segments are ~5s apart, so the queue depth is
// normally 0-1; ordering keeps the server manifest append-mostly and
// lets the proxy process the backlog in sequence.

import { apiUrl } from '../apiBase.ts';
import {
  listPending, removeSegment, listLedger, getLedger, updateLedger, removeLedger,
  type PendingSegment, type CaptureLedgerEntry,
} from './segmentStore.ts';
import { log } from '../util/log.ts';

export interface UploaderOpts {
  fetchFn?: typeof fetch;
  /** First-retry delay; doubles per consecutive failure. Tests shrink it. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Called when the queue fully drains (pill "all uploaded" state). */
  onDrained?: () => void;
  onBlocked?: (id: string, reason: string) => void;
  /** Called when a segment is parked locally. */
  onDropped?: (seg: PendingSegment, reason: string) => void;
  /** The server now knows this capture (create acked). `capture` is the
   *  server's manifest — the recorder reads the linked chat / title the
   *  server settled on. */
  onRegistered?: (entry: CaptureLedgerEntry, capture: any) => void;
  /** Registration refused for good (4xx). Audio stays buffered. */
  onRegisterFailed?: (entry: CaptureLedgerEntry, reason: string) => void;
  /** `POST /stop` acked for a capture the user had stopped offline. */
  onStopped?: (captureId: string, title: string) => void;
  /** Queue depth after every listing and every ack, with the captures
   *  that still have audio buffered — the pill's "Uploading k of N" /
   *  "saved on this device" feed (sync transparency, 2026-10-23). */
  onProgress?: (info: { pending: number; captureIds: string[] }) => void;
  /** Network reachability as observed by the last request: false after a
   *  fetch that threw, true after any HTTP answer. Drives the pill's
   *  "offline — saving locally" chip. */
  onNetwork?: (online: boolean) => void;
  /** The server acknowledged one segment (its durable row is gone). The
   *  web engine forwards this to the orchestrator's counters. */
  onAcked?: (seg: PendingSegment) => void;
  /** Segments a capture ENGINE still holds outside this buffer (the
   *  native recorder's background uploads, 2026-11-16). A deferred stop
   *  must wait for those too: /stop finalizes the capture and freezes
   *  late segments. Returns the count for a capture id. */
  externalPending?: (captureId: string) => number;
}

const MAX_SHA_ATTEMPTS = 3;

type Outcome = { kind: 'ok' | 'retry' } | { kind: 'terminal'; reason: string };

function classify(status: number, create = false): Outcome {
  if (status >= 200 && status < 300) return { kind: 'ok' };
  if (!status || status >= 500 || [401, 403, 408, 425, 429].includes(status)
      || (create && status === 409)) return { kind: 'retry' };
  return { kind: 'terminal', reason: `HTTP ${status}` };
}

export interface Uploader {
  /** Nudge the drain loop (call after every segmentStore.put, ledger
   *  change, or `online` event). Safe to call while a drain is running —
   *  coalesces. */
  kick(): void;
  /** Un-acked segments at last check (UI hint, not authoritative). */
  pendingCount(): number;
  /** Resolve when no runnable work remains. Parked audio still counts as pending. */
  drained(): Promise<void>;
}

async function sha256Hex(blob: Blob): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;   // no subtle crypto (http origin) → server hashes anyway
  }
}

const JSON_HEADERS = { 'content-type': 'application/json', 'x-parley-client': 'pwa-recorder' };

export function createUploader(opts: UploaderOpts = {}): Uploader {
  const fetchFn = opts.fetchFn ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const baseDelay = opts.baseDelayMs ?? 1000;
  const maxDelay = opts.maxDelayMs ?? 60_000;

  let running = false;
  let rerun = false;
  let failures = 0;
  let pending = 0;
  let drainedResolvers: (() => void)[] = [];
  const shaAttempts = new Map<string, number>();
  // Quarantined segments: durable copy KEPT in IDB, skipped for the
  // rest of this session so they can't dam the queue. Recoverable
  // later (retro re-upload tooling / manual).
  const parked = new Set<string>();
  // Refused lifecycle commands stay on disk for recovery after reload.
  const parkedCaptures = new Set<string>();
  let lastOnline: boolean | null = null;

  function notifyDrained(): void {
    const rs = drainedResolvers;
    drainedResolvers = [];
    for (const r of rs) r();
    if (!pending && !parkedCaptures.size) opts.onDrained?.();
  }

  function network(online: boolean): void {
    if (lastOnline === online) return;
    lastOnline = online;
    opts.onNetwork?.(online);
  }

  /** fetch that reports reachability; throws on network failure. */
  async function call(url: string, init?: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await fetchFn(url, init);
    } catch (e) {
      network(false);
      throw e;
    }
    network(true);
    return res;
  }

  // ── registration (offline-started captures) ──────────────────────

  function commandResult(res: Response, id: string, command: string) {
    const outcome = classify(res.status);
    if (outcome.kind === 'terminal') {
      log(`[capture-upload] ${id} ${command} refused: ${outcome.reason}; intent kept`);
      opts.onBlocked?.(id, `${command}: ${outcome.reason}`);
      return 'parked';
    }
    return outcome.kind;
  }

  async function ensureRegistered(captureId: string): Promise<'ready' | 'retry' | 'parked'> {
    const entry = await getLedger(captureId);
    if (!entry) return 'ready';                        // pre-ledger capture: server created it
    if (entry.registerFailed || entry.discardedAt) return 'parked';
    if (!entry.registered) {
      let res: Response;
      try {
        res = await call(apiUrl('/api/parley/captures'), {
          method: 'POST', headers: JSON_HEADERS,
          body: JSON.stringify({
            id: entry.id,
            title: entry.title || undefined,
            linked_chat: entry.linkedChat || undefined,
            minted_session: entry.mintedSession || undefined,
            diarize: entry.diarize,
            auto_ingest: entry.autoIngest,
          }),
        });
      } catch {
        return 'retry';
      }
      const outcome = classify(res.status, true);
      if (outcome.kind === 'retry') return 'retry';
      if (outcome.kind === 'terminal') {
        const err = await res.json().catch(() => ({} as any));
        const reason = String(err?.error || `create refused (${res.status})`);
        await updateLedger(captureId, { registerFailed: reason, registrationStatus: res.status });
        log(`[capture-upload] ${captureId}: registration refused — ${reason}; audio kept, segments parked`);
        opts.onRegisterFailed?.(entry, reason);
        return 'parked';
      }
      const body = await res.json().catch(() => ({} as any));
      const updated = await updateLedger(captureId, { registered: true });
      opts.onRegistered?.(updated ?? { ...entry, registered: true }, body?.capture ?? null);
    }
    const fresh = (await getLedger(captureId)) ?? entry;
    if (!fresh.activated) {
      try {
        const res = await call(apiUrl(`/api/parley/captures/${encodeURIComponent(captureId)}/activate`), {
          method: 'POST', headers: JSON_HEADERS,
        });
        const result = commandResult(res, captureId, 'activate');
        if (result !== 'ok') return result;
        await updateLedger(captureId, { activated: true });
      } catch {
        return 'retry';
      }
    }
    return 'ready';
  }

  // Run metadata after audio so a rejected edit cannot block recording.
  async function sendEdits(entry: CaptureLedgerEntry) {
    const url = apiUrl(`/api/parley/captures/${encodeURIComponent(entry.id)}`);
    const title = entry.titleDirty;
    const time = entry.marks[0];
    try {
      const res = await call(title ? url : url + '/marks', {
        method: title ? 'PATCH' : 'POST', headers: JSON_HEADERS,
        body: JSON.stringify(title ? { title: entry.title } : { t_ms: time }),
      });
      const result = commandResult(res, entry.id, title ? 'title' : 'mark');
      if (result !== 'ok') return result;
      await updateLedger(entry.id, e => {
        if (!title) e.marks = e.marks.filter(t => t !== time);
        else if (e.title === entry.title) e.titleDirty = false;
      });
    } catch { return 'retry' as const; }
    return 'ready';
  }

  // ── segments ────────────────────────────────────────────────────

  async function uploadOne(seg: PendingSegment): Promise<'acked' | 'retry' | { parked: string } | 'unregistered'> {
    const sha = await sha256Hex(seg.blob);
    const headers: Record<string, string> = {
      'content-type': seg.mime || 'application/octet-stream',
      'x-parley-t0-ms': String(seg.t0Ms),
    };
    if (seg.nextT0Ms != null) headers['x-parley-next-t0-ms'] = String(seg.nextT0Ms);
    if (sha) headers['x-parley-sha256'] = sha;
    let res: Response;
    try {
      res = await call(
        apiUrl(`/api/parley/captures/${encodeURIComponent(seg.captureId)}/segments/${seg.seq}`),
        { method: 'POST', headers, body: seg.blob },
      );
    } catch {
      return 'retry';                    // network — transient by definition
    }
    if (res.ok) return 'acked';          // includes duplicate:true re-acks
    if (res.status === 404) {
      // The server has not met this capture: an offline start whose
      // create has not landed, or a lost create ack. Re-register and
      // come back; a capture with no ledger row really is gone.
      const entry = await getLedger(seg.captureId);
      if (!entry) return { parked: 'permanent' };
      await updateLedger(seg.captureId, { registered: false, activated: false });
      return 'unregistered';
    }
    if (res.status === 409) {
      const { code } = await res.json().catch(() => null) ?? {};
      if (code === 'sha_mismatch') {
        const n = (shaAttempts.get(seg.key) ?? 0) + 1;
        shaAttempts.set(seg.key, n);
        if (n < MAX_SHA_ATTEMPTS) return 'retry';
      }
      return { parked: typeof code === 'string' ? code : 'unknown_conflict' };
    }
    const outcome = classify(res.status);
    return outcome.kind === 'terminal' ? { parked: outcome.reason } : 'retry';
  }

  function runnable(entry: CaptureLedgerEntry): boolean {
    return !entry.discardedAt && !entry.registerFailed && !parkedCaptures.has(entry.id);
  }

  // Also retry commands when there are no segments to trigger a drain.
  async function commandsOwed(): Promise<CaptureLedgerEntry[]> {
    return (await listLedger()).filter(e =>
      runnable(e) && (!e.registered || !e.activated || e.titleDirty || e.marks.length));
  }

  // ── deferred stops ──────────────────────────────────────────────

  /** Ledger rows the user has stopped whose audio is fully acked. */
  async function stopsOwed(queue: PendingSegment[]): Promise<CaptureLedgerEntry[]> {
    const withAudio = new Set(queue.map((s) => s.captureId));
    return (await listLedger()).filter((e) =>
      runnable(e) && e.stopRequested && e.registered && e.activated && !e.titleDirty && !e.marks.length
      && !withAudio.has(e.id) && (opts.externalPending?.(e.id) ?? 0) === 0);
  }

  async function postStop(entry: CaptureLedgerEntry): Promise<'done' | 'retry' | 'parked'> {
    // The final seal may have landed between the queue snapshot and the
    // ledger read. stopRequested is written only after the engine seals.
    if ((await listPending()).some(s => s.captureId === entry.id)) return 'retry';
    try {
      const res = await call(apiUrl(`/api/parley/captures/${encodeURIComponent(entry.id)}/stop`), {
        method: 'POST', headers: JSON_HEADERS,
      });
      const result = commandResult(res, entry.id, 'stop');
      if (result === 'parked') { parkedCaptures.add(entry.id); return 'parked'; }
      if (result === 'ok') {
        await removeLedger(entry.id);
        opts.onStopped?.(entry.id, entry.title);
        return 'done';
      }
      return 'retry';
    } catch {
      return 'retry';
    }
  }

  // ── drain loop ──────────────────────────────────────────────────

  async function backoff(): Promise<void> {
    failures += 1;
    const delay = Math.min(maxDelay, baseDelay * 2 ** Math.min(failures - 1, 10));
    await new Promise((r) => setTimeout(r, delay));
  }

  async function drain(): Promise<void> {
    if (running) { rerun = true; return; }
    running = true;
    try {
      for (;;) {
        // Partial rows are segments still being recorded — the seal
        // replaces them; uploading one would hand the server a prefix
        // it later refuses to overwrite (same seq, different sha → 409).
        const all = await listPending();
        const discarded = new Set((await listLedger()).filter(e => e.discardedAt).map(e => e.id));
        const sealed = all.filter(s => !s.partial && !discarded.has(s.captureId));
        const queue = sealed.filter(s => !parked.has(s.key) && !parkedCaptures.has(s.captureId));
        pending = sealed.length;
        opts.onProgress?.({ pending, captureIds: Array.from(new Set(sealed.map(s => s.captureId))) });
        if (!queue.length) {
          // Nothing to upload: register captures the server hasn't met…
          const commands = await commandsOwed();
          if (commands.length) {
            const entry = commands[0];
            const reg = entry.registered && entry.activated
              ? await sendEdits(entry) : await ensureRegistered(entry.id);
            if (reg === 'retry') { await backoff(); continue; }
            if (reg === 'parked') parkedCaptures.add(entry.id);
            failures = 0;
            continue;
          }
          // …then settle any stops that were waiting on the audio.
          const owed = await stopsOwed(all);
          if (owed.length) {
            const outcome = await postStop(owed[0]);
            if (outcome === 'retry') { await backoff(); continue; }
            failures = 0;
            continue;
          }
          notifyDrained();
          if (!rerun) break;
          rerun = false;
          continue;
        }
        const seg = queue[0];
        const reg = await ensureRegistered(seg.captureId);
        if (reg === 'retry') { await backoff(); continue; }
        if (reg === 'parked') {
          parkedCaptures.add(seg.captureId);
          opts.onDropped?.(seg, 'unregistered');
          continue;
        }
        const outcome = await uploadOne(seg);
        if (outcome === 'acked') {
          failures = 0;
          shaAttempts.delete(seg.key);
          await removeSegment(seg.key);
          pending -= 1;
          opts.onAcked?.(seg);
          continue;
        }
        if (outcome === 'unregistered') { await backoff(); continue; }   // re-registers on the next pass
        if (typeof outcome === 'object') {
          log(`[capture-upload] parking segment ${seg.key} (${outcome.parked}; durable copy kept)`);
          parked.add(seg.key);
          opts.onDropped?.(seg, outcome.parked);
          continue;
        }
        // retry: back off, then loop re-lists (picks up new segments too)
        await backoff();
      }
    } finally {
      running = false;
    }
  }

  return {
    kick() { void drain(); },
    pendingCount() { return pending; },
    drained() {
      return new Promise<void>((resolve) => {
        drainedResolvers.push(resolve);
        void drain();
      });
    },
  };
}
