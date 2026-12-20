/**
 * @fileoverview Which words did the two-pass finalisation change? (2026-12-20)
 *
 * Two-pass dictation replaces the words written live with a second, more
 * accurate transcript, and the fitting rules may change a capital or a full
 * stop. To the speaker that reads as the text silently changing, so the
 * changed words are flashed in the composer (composerQuotes.ts flashCorrections).
 * This is the pure part: a word-level diff of the live text against the final
 * text, returning where the FINAL text differs. Runs once per finalisation.
 *
 * Tokens are words (letters/digits with inner ' ’ -) and single punctuation
 * marks, so "Hello world" -> "hello, world" marks "hello" and ",", not the
 * whole phrase. Comparison is exact (a capital is a change). Deleted words
 * leave no range: the flash shows what is new, and a deletion has no text.
 */

export interface Range { start: number; end: number }

interface Token { text: string; start: number; end: number }

const TOKEN = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}]/gu;

function tokenize(s: string): Token[] {
  const out: Token[] = [];
  for (const m of s.matchAll(TOKEN)) out.push({ text: m[0], start: m.index!, end: m.index! + m[0].length });
  return out;
}

/** Above this many token pairs the middle is marked whole rather than diffed. */
const MAX_CELLS = 250_000;

/** Ranges of `final` (character offsets) whose words are new or changed
 *  relative to `live`. Adjacent changed tokens merge, bridging the space
 *  between them; identical texts give []. */
export function changedRanges(live: string, final: string): Range[] {
  if (live === final) return [];
  const a = tokenize(live), b = tokenize(final);
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo].text === b[lo].text) lo++;
  let ha = a.length, hb = b.length;
  while (ha > lo && hb > lo && a[ha - 1].text === b[hb - 1].text) { ha--; hb--; }
  const n = ha - lo, m = hb - lo;
  const changed: boolean[] = new Array(m).fill(true);
  if (n > 0 && m > 0 && n * m <= MAX_CELLS) {
    // Longest common subsequence of the differing middle; tokens on it are unchanged.
    const w = m + 1;
    const dp = new Uint16Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = a[lo + i].text === b[lo + j].text
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[lo + i].text === b[lo + j].text) { changed[j] = false; i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
      else j++;
    }
  }
  const ranges: Range[] = [];
  for (let j = 0; j < m; j++) {
    if (!changed[j]) continue;
    const t = b[lo + j];
    const last = ranges[ranges.length - 1];
    // Merge with the previous range only across plain whitespace (never across an unchanged token).
    if (last && j > 0 && changed[j - 1] && /^\s*$/.test(final.slice(last.end, t.start))) last.end = t.end;
    else ranges.push({ start: t.start, end: t.end });
  }
  return ranges;
}
