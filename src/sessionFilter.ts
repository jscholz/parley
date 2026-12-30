/**
 * @fileoverview Pure filter parsing + matching for the inline session drawer
 * filter and the cmd+K palette. No DOM, no IDB — just string in, predicates
 * out, so the cmd+K palette and the drawer can share identical syntax.
 *
 * Syntax (intentionally minimal — anything fancier was deferred):
 *   - Whitespace-separated tokens, ALL must match (AND across tokens).
 *   - Tokens with `*` or `?` are treated as glob patterns; everything else
 *     is a case-insensitive substring match.
 *   - Field-prefix tokens (`source:whatsapp`, `id:abc`) are TOLERATED so a
 *     future iteration can light up field-aware matching without breaking
 *     existing UI/persistence. Today the prefix is stripped and the value
 *     part is matched as a normal token. Empty-value tokens (`source:`)
 *     are dropped entirely — they shouldn't filter the list to nothing.
 *   - Empty input → pass-through (no filtering).
 *
 * Match fields (2026-09-12 redesign — Regression: match reasons were unclear): a row matches on what the drawer SHOWS —
 * its display label (title, else first-message snippet, else raw id)
 * plus the source chip. ALL terms+globs must hit in that text. Hidden
 * fields (the snippet behind a title, rolled-up agent session ids)
 * never produce a text match. Pasted ids are served by a separate,
 * explicit id pass (`matchSession` → 'id') so the UI can label the
 * reason.
 */

export type FilterQuery = {
  raw: string;
  /** Plain substring terms — case-insensitive, AND'd. */
  terms: string[];
  /** Glob patterns (* / ?) — converted to regex at apply time. */
  globs: string[];
};

export type SessionRow = {
  id?: string;
  title?: string | null;
  snippet?: string | null;
  source?: string | null;
  /** Space-joined raw agent session ids rolled up into this row.
   *  Lets a pasted session id (e.g. 20260611_223425_98bd2b) match
   *  even though the row's own id is the parley:<uuid> chat id (source-prefixed, gateway-drawer form). */
  sessionIds?: string | null;
  [k: string]: any;
};

const RESERVED_PREFIXES = new Set(['source', 'id', 'title', 'snippet']);

/** Split on whitespace + tolerate field-prefix syntax we haven't shipped yet. */
export function parseQuery(input: string): FilterQuery {
  const raw = (input || '').trim();
  if (!raw) return { raw: '', terms: [], globs: [] };
  const tokens = raw.split(/\s+/).filter(Boolean);
  const terms: string[] = [];
  const globs: string[] = [];
  for (let tok of tokens) {
    // Strip a tolerated `prefix:` so the value half still matches as a
    // normal term. Unknown prefixes pass through untouched (treated as
    // part of the term so weird inputs don't silently vanish).
    const colonIdx = tok.indexOf(':');
    if (colonIdx > 0) {
      const prefix = tok.slice(0, colonIdx).toLowerCase();
      const value = tok.slice(colonIdx + 1);
      if (RESERVED_PREFIXES.has(prefix)) {
        if (!value) continue;  // empty value — drop entirely
        tok = value;
      }
    }
    if (tok.includes('*') || tok.includes('?')) globs.push(tok);
    else terms.push(tok);
  }
  return { raw, terms, globs };
}

/** Convert a glob token to a case-insensitive RegExp.
 *  `*` → `.*`, `?` → `.`, everything else escaped. Anchored on neither end
 *  so `foo*bar` still acts substringy at the edges (matches `xfoo123barx`).
 *  Scoped `^` would surprise users coming from typical "grep-style" filters. */
function globToRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(pattern, 'i');
}

/** The label the drawer renders for a row: user or agent title, else the
 *  first-message snippet, else the raw id. Search matches THIS string so
 *  a hit is always visible in the row that claims it. */
export function displayLabel(s: SessionRow): string {
  return String(s.title || s.snippet || s.id || '');
}

/** Why a row matched: `'title'` = every term/glob hit the visible label
 *  (or source chip); `'id'` = the single query token is a fragment of the
 *  row's chat id or one of its rolled-up agent session ids. */
export type SessionMatch = 'title' | 'id';

/** A lone `[A-Za-z0-9_]{4,}` token is the only shape we treat as a
 *  possible id fragment — same rule as the backend's id pass. */
const ID_TOKEN_RE = /^[A-Za-z0-9_]{4,}$/;

type Compiled = { termsLc: string[]; globRes: RegExp[]; idToken: string | null };

function compile(q: FilterQuery): Compiled {
  const termsLc = q.terms.map((t) => t.toLowerCase());
  const idToken = (q.terms.length === 1 && !q.globs.length && ID_TOKEN_RE.test(q.terms[0]))
    ? termsLc[0] : null;
  return { termsLc, globRes: q.globs.map(globToRegex), idToken };
}

function matchCompiled(s: SessionRow, c: Compiled): SessionMatch | null {
  const hay = [displayLabel(s), s.source]
    .filter((v) => v != null && v !== '')
    .join('\u0001')
    .toLowerCase();
  let ok = true;
  for (const t of c.termsLc) if (!hay.includes(t)) { ok = false; break; }
  if (ok) for (const re of c.globRes) if (!re.test(hay)) { ok = false; break; }
  if (ok) return 'title';
  if (c.idToken) {
    const ids = [s.id, s.sessionIds].filter(Boolean).join(' ').toLowerCase();
    if (ids.includes(c.idToken)) return 'id';
  }
  return null;
}

/** Classify one row against a parsed query. Empty query → 'title' (pass). */
export function matchSession(s: SessionRow, q: FilterQuery): SessionMatch | null {
  if (!q.terms.length && !q.globs.length) return 'title';
  return matchCompiled(s, compile(q));
}

/** Drawer lens chips — All · Meetings · Unread · Drafts (2026-10-20,
 *  WhatsApp-style; supersedes the funnel button whose one option was
 *  "Has recording"). Single-select, per-device, session-ephemeral. The
 *  list is ALWAYS recency-ordered; a lens only narrows it. */
export type DrawerLens = 'all' | 'meetings' | 'unread' | 'drafts';
export const DRAWER_LENSES: ReadonlyArray<{ lens: DrawerLens; label: string }> = [
  { lens: 'all', label: 'All' },
  { lens: 'meetings', label: 'Meetings' },
  { lens: 'unread', label: 'Unread' },
  { lens: 'drafts', label: 'Drafts' },
];

export type LensProbes = {
  hasRec: (chatId: string) => boolean;
  isUnread: (chatId: string) => boolean;
  hasDraft: (chatId: string) => boolean;
  /** Unread lens only: chats that were unread while the lens is on stay
   *  listed after you read them (WhatsApp keeps the row until you leave
   *  the filter — otherwise opening a chat makes it vanish under you). */
  keep?: (chatId: string) => boolean;
};

/** Apply a lens on top of the text filter. Pure; order-preserving. */
export function applyLens<T extends SessionRow>(sessions: T[], lens: DrawerLens, p: LensProbes): T[] {
  if (lens === 'all') return sessions;
  const test = lens === 'meetings' ? p.hasRec
    : lens === 'unread' ? (id: string) => p.isUnread(id) || !!p.keep?.(id)
    : p.hasDraft;
  return sessions.filter((s) => !!s.id && test(s.id));
}

/** The Unread lens chip's number: the MESSAGE total, Σ of the same
 *  per-chat numbers the row chips show — so it equals the sum of every
 *  row chip (listed or hidden by the current lens) and, because the
 *  server force-includes every unread chat in the sessions window, the
 *  app icon badge too. One number everywhere (2026-12-30: dock 19 next
 *  to "Unread 7", the old chat count, read as a contradiction). Pure. */
export function unreadLensTotal(sessions: ReadonlyArray<SessionRow>, unreadFor: (chatId: string) => number): number {
  let n = 0;
  const seen = new Set<string>();
  for (const s of sessions) {
    if (!s?.id || seen.has(s.id)) continue;
    seen.add(s.id);
    const c = unreadFor(s.id);
    if (c > 0) n += c;
  }
  return n;
}

/** Filter a session list against a parsed query. AND across all
 *  terms+globs on the visible label, or an explicit id-fragment match.
 *  Empty query is pass-through. */
export function applyFilter<T extends SessionRow>(sessions: T[], q: FilterQuery): T[] {
  if (!q.terms.length && !q.globs.length) return sessions;
  const c = compile(q);
  return sessions.filter((s) => matchCompiled(s, c) !== null);
}
