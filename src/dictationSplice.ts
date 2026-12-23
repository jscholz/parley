/**
 * @fileoverview Fit dictated words into the text around them (2026-12-17,
 * "layer 1" of the dictation polish). Speech-to-text formats every phrase as
 * a standalone sentence — "At the bottom." — so a phrase dictated into the
 * middle of a typed sentence used to land as
 *   "Can you add a section At the bottom.  about where we landed".
 * The rules, applied only where the words land mid-text:
 *   - lowercase the first word unless the text before ends a sentence (or
 *     there is none); names stay: "I", acronyms, mixed-case words (iPhone),
 *     and anything in the dictation vocabulary;
 *   - drop the closing . ! ? when the text after carries on in lowercase (or
 *     starts with its own punctuation);
 *   - spaces: one on each side where the words would touch other text, none
 *     before punctuation, never doubled.
 * No model, no network: the same rules the iPhone app applies
 * (ComposerMarkdown.insertDictation). Pure, so the tests pin it.
 */

/** Does the text before the insertion point end a sentence (or is there none)? */
export function startsSentence(before: string): boolean {
  const t = before.replace(/[ \t]+$/, '');
  if (!t.trim()) return true;
  if (/\n$/.test(t)) return true;
  return /[.!?]["'”’)\]]*$/.test(t);
}

/** A word whose capital is part of the word, not just sentence case. */
function keepsCapital(word: string, vocabulary: ReadonlySet<string>): boolean {
  if (word === 'I' || /^I['’]/.test(word)) return true;
  if (/^[A-Z0-9]{2,}$/.test(word)) return true;              // acronym: MRI, Q7
  if (/[A-Z]/.test(word.slice(1))) return true;              // iPhone, McDonald, DeepMind
  if (vocabulary.has(word)) return true;
  for (const term of vocabulary) if (term.startsWith(word + ' ')) return true;   // "Raspberry Pi"
  return false;
}

/** The dictated text as it should be written between `before` and `after`. */
export function fitDictation(text: string, before: string, after: string, vocabulary: ReadonlySet<string> = new Set()): string {
  let t = text.trim();
  if (!t) return t;
  if (!startsSentence(before)) {
    const m = /^([A-Za-z][\p{L}\p{N}'’-]*)/u.exec(t);
    if (m && /^[A-Z]/.test(m[1]) && !keepsCapital(m[1], vocabulary)) t = m[1][0].toLowerCase() + t.slice(1);
  }
  const rest = after.replace(/^[ \t]+/, '');
  if (/^\p{Ll}/u.test(rest)) t = t.replace(/[.!?]+$/, '');            // the sentence carries on
  else if (/^[.,;:!?]/.test(rest)) t = t.replace(/[.,;:!?]+$/, '');   // it has its own punctuation
  return t;
}

/** The exact string to insert at the caret: the fitted words plus the spaces they need. */
export function spliceDictation(text: string, before: string, after: string, vocabulary: ReadonlySet<string> = new Set()): string {
  const t = fitDictation(text, before, after, vocabulary);
  if (!t) return '';
  const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  // A trailing space keeps the next dictation or typed word apart; none when
  // the text after already starts with a space or with punctuation.
  const trail = after.length === 0 ? ' ' : /^[\s.,;:!?)\]”’]/.test(after) ? '' : ' ';
  return lead + t + trail;
}

// ── Live dictation (2026-12-17, the web port of the iPhone app's) ─────────

/** The words a live update writes, as they should sit between `before` and
 *  `after`: the fitted words, a space before them where they would touch the
 *  text before, and one after them only where text follows and would touch
 *  them. Unlike spliceDictation, no trailing space at the very end of the
 *  text: the phrase may still grow, and the utterance end adds the space.
 *  `wordsStart`/`wordsEnd` locate the fitted words inside `insert`. */
export interface LiveSplice { insert: string; wordsStart: number; wordsEnd: number }

export function spliceLive(text: string, before: string, after: string, vocabulary: ReadonlySet<string> = new Set()): LiveSplice {
  const words = fitDictation(text, before, after, vocabulary);
  if (!words) return { insert: '', wordsStart: 0, wordsEnd: 0 };
  const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const trail = after.length === 0 || /^[\s.,;:!?)\]”’]/.test(after) ? '' : ' ';
  return { insert: lead + words + trail, wordsStart: lead.length, wordsEnd: lead.length + words.length };
}

/** Two-pass dictation: the one-pass transcript `text` written in place of
 *  value[start, end) — the words this dictation wrote live — fitted into the
 *  sentence around it. Returns the replacement for that range and where the
 *  fitted words end in the new value; null when there is nothing to put
 *  there (empty transcript, empty range): the live text then stays. */
export function replaceDictated(value: string, start: number, end: number, text: string, vocabulary: ReadonlySet<string> = new Set()):
  { insert: string; wordsEnd: number } | null {
  if (!(start >= 0 && end > start && end <= value.length)) return null;
  const s = spliceLive(text, value.slice(0, start), value.slice(end), vocabulary);
  if (!s.insert) return null;
  return { insert: s.insert, wordsEnd: start + s.wordsEnd };
}

/** Words a sentence cannot end on: a full stop after one of these at the join
 *  of two dictated phrases came from a pause, not from the speaker. Same list
 *  as the iPhone app (ComposerMarkdown.openEnders). */
export const OPEN_ENDERS: ReadonlySet<string> = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'about', 'into', 'onto', 'over',
  'under', 'between', 'through', 'and', 'or', 'but', 'nor', 'because', 'so', 'that', 'which', 'who', 'whose',
  'whom', 'my', 'your', 'his', 'her', 'our', 'their', 'its', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'will', 'would', 'can', 'could', 'should', 'shall', 'may', 'might', 'must', 'do', 'does', 'did', 'have', 'has',
  'had', 'than', 'as', 'if', 'when', 'while', 'not', 'very', 'just', 'this', 'these', 'those', 'some', 'any',
  'every', 'each', 'we', 'you', 'he', 'she', 'they', "i'm", "you're", "we're", "they're", "it's", "let's",
]);

/** Words that, opening the next dictated phrase, carry the previous sentence on. */
export const CONTINUERS: ReadonlySet<string> = new Set([
  'and', 'but', 'or', 'nor', 'so', 'because', 'which', 'that', 'who', 'whom', 'whose', 'than',
]);

/** A word as the join rule compares it: lowercase, curly apostrophes
 *  straightened, surrounding punctuation dropped. */
function bareWord(w: string | undefined): string {
  return (w ?? '').toLowerCase().replace(/’/g, "'").replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, '');
}

/** The join of two dictated phrases: does the full stop at the end of
 *  `before` (the previous phrase) belong to a pause rather than to the
 *  sentence? True when the previous phrase ends on a word a sentence cannot
 *  end on, or `next` opens like a continuation. Only "." — never "?", "!" or
 *  "…" (nor ".."). Port of ComposerMarkdown.pauseStop. */
export function pauseStop(before: string, next: string): boolean {
  const b = before.replace(/[ \t]+$/, '');
  if (!b.endsWith('.') || b.endsWith('..')) return false;
  const lastWord = bareWord(b.slice(0, -1).split(/\s+/).pop());
  const firstWord = bareWord(next.trim().split(/\s+/)[0]);
  return OPEN_ENDERS.has(lastWord) || CONTINUERS.has(firstWord);
}

/** Where the join rule applies in live dictation: `prevEnd` is the end of the
 *  previous dictated phrase in `value` (null when there is none, or the user
 *  has typed since), `at` is where the new final phrase `next` lands. Returns
 *  the index of the full stop to drop, or -1. The new phrase must land
 *  directly after the previous one (only spaces between). */
export function pauseStopAt(value: string, prevEnd: number | null, at: number, next: string): number {
  if (prevEnd === null || prevEnd <= 0 || at < prevEnd || at > value.length) return -1;
  if (!/^[ \t]*$/.test(value.slice(prevEnd, at))) return -1;
  if (value.charAt(prevEnd - 1) !== '.') return -1;
  return pauseStop(value.slice(0, prevEnd), next) ? prevEnd - 1 : -1;
}
