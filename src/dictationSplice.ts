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
  if (/^[A-Z0-9]{2,}$/.test(word)) return true;              // acronym: MRI, R2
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
