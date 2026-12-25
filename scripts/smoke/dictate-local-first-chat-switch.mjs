// Local-first live dictation (2026-12-25): switching chats mid-take loses
// nothing. A dictation is bound to its origin chat; switching away ends it
// there (as before), and whatever the socket had not delivered still reaches
// the ORIGIN's draft:
//   A. the link is down when he switches → the recording goes to the batch
//      route; its transcript replaces the partial live words in A's draft;
//      B's composer gets no "Transcribing…" row and no words;
//   B. the link is behind when he switches → the bridge's transcript of the
//      complete take replaces the live words in A's draft.

import { waitForReady, resetServerSettings, assert, pollUntil, openSidebar, clickRow, waitForDrawerQuiet } from './lib.mjs';
import { installDictationBridge, wordsIn, completeRun, FRAMES_PER_WORD } from './lib-dictation-socket.mjs';
import { tapLiveDictation, setLiveDictation, waitRecording, waitDictationOver } from './lib-dictation-flow.mjs';

export const NAME = 'dictate-local-first-chat-switch';
export const DESCRIPTION = 'Local-first dictation: a chat switch mid-take sends the undelivered words to the origin chat\'s draft, never lost, never into the other chat';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const AUDIO_FIXTURE = 'capture-tone.wav';

const CHAT_A = 'mock-lf-switch-a';
const CHAT_B = 'mock-lf-switch-b';

export function MOCK_SETUP(mock) {
  const t0 = Date.now() / 1000 - 300;
  mock.addChat(CHAT_A, { title: 'Origin', messages: [{ role: 'user', content: 'LF-A-SEED', parley_id: 'umsg_lf_a', timestamp: t0 }], lastActiveAt: Date.now() - 2000 });
  mock.addChat(CHAT_B, { title: 'Elsewhere', messages: [{ role: 'user', content: 'LF-B-SEED', parley_id: 'umsg_lf_b', timestamp: t0 + 10 }], lastActiveAt: Date.now() - 1000 });
}

const draftFor = (page, id) => page.evaluate(async (c) => (await import('/build/composerDrafts.mjs')).getDraft(c), id);
async function settleAt(page, needle) {
  await page.waitForFunction((n) => (document.getElementById('transcript')?.textContent || '').includes(n), needle, { timeout: 8_000, polling: 50 });
  await waitForDrawerQuiet(page);
}
const liveWordCount = () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length;

export default async function run({ page, log }) {
  const bridge = await installDictationBridge(page);
  const posts = [];
  await page.route(/\/transcribe(\?|$)/, async (route) => {
    posts.push(route.request().postDataBuffer()?.length ?? 0);
    await new Promise((r) => setTimeout(r, 1_000));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, transcript: 'Everything said in the origin.' }) });
  });
  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false, dictateRealtime: true });
  await openSidebar(page);

  // ── A: link down at the switch → batch route → origin's draft ──
  await clickRow(page, CHAT_A);
  await settleAt(page, 'LF-A-SEED');
  await setLiveDictation(page, { twoPass: true });
  await tapLiveDictation(page);
  await waitRecording(page, 'A');
  await pollUntil(page, liveWordCount, undefined, { timeout: 8_000, label: 'A: no live words' });
  bridge.admit = 'refuse';
  bridge.dropAll();
  await page.waitForTimeout(1_500);
  await clickRow(page, CHAT_B);
  await settleAt(page, 'LF-B-SEED');
  await waitDictationOver(page, 'A');
  await pollUntil(page, async (a) => (await (await import('/build/composerDrafts.mjs')).getDraft(a)).includes('Everything said in the origin'),
    CHAT_A, { timeout: 15_000, label: 'A: the take never reached the origin\'s draft' });
  const draftA = await draftFor(page, CHAT_A);
  assert(!/\bw\d+\b/i.test(draftA), `A: the partial live words give way to the complete transcript, draft "${draftA}"`);
  assert(posts.length === 1, `A: one batch upload, got ${posts.length}`);
  const inB = await page.evaluate(() => ({ value: document.getElementById('composer-input')?.value ?? '', row: !!document.querySelector('.memo-bar') }));
  assert(inB.value === '' && !inB.row, `A: B's composer stays untouched (no words, no Transcribing row): ${JSON.stringify(inB)}`);
  log(`A ✓ switched while offline: the take landed in the origin's draft ("${draftA}"), B untouched`);

  // ── B: link behind at the switch → complete-take final → origin's draft ──
  bridge.admit = 'ok';
  bridge.finalText = (take) => `Complete: ${bridge.words(take)}.`;
  await page.evaluate(async (a) => { (await import('/build/composerDrafts.mjs')).replaceDraft(a, ''); }, CHAT_A);
  await clickRow(page, CHAT_A);
  await settleAt(page, 'LF-A-SEED');
  await setLiveDictation(page, { twoPass: true });
  await tapLiveDictation(page);
  await waitRecording(page, 'B');
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 3,
    undefined, { timeout: 8_000, label: 'B: no live words' });
  // The bridge falls behind (no acks for a moment): audio the live words do not cover.
  bridge.silent = true;
  await page.waitForTimeout(1_000);
  await clickRow(page, CHAT_B);
  bridge.silent = false;
  await settleAt(page, 'LF-B-SEED');
  await waitDictationOver(page, 'B');
  await pollUntil(page, async (a) => (await (await import('/build/composerDrafts.mjs')).getDraft(a)).startsWith('Complete:'),
    CHAT_A, { timeout: 15_000, label: 'B: the complete-take transcript never replaced the live words in the origin\'s draft' });
  const draftB = await draftFor(page, CHAT_A);
  const words = wordsIn(draftB);
  const fin = bridge.finishes.at(-1);
  assert(fin && completeRun(words) && words.length === Math.ceil(fin.seq / FRAMES_PER_WORD),
    `B: the origin's draft holds every word once: "${draftB}"`);
  assert(await page.evaluate(() => (document.getElementById('composer-input')?.value ?? '') === ''), 'B: nothing lands in B');
  log(`B ✓ switched while behind: the complete-take transcript replaced the live words in the origin's draft (${words.length} words)`);

  // ── C: words at TWO carets, link behind at the switch → the complete take
  // (with word times) is placed by its stamps in the origin's draft: the
  // words the live text did not cover are not lost (2026-12-25 review). ──
  bridge.finalText = null;
  await page.evaluate(async (a) => { (await import('/build/composerDrafts.mjs')).replaceDraft(a, ''); }, CHAT_A);
  await clickRow(page, CHAT_A);
  await settleAt(page, 'LF-A-SEED');
  await setLiveDictation(page, { twoPass: true });
  await page.evaluate(() => {
    const ta = document.getElementById('composer-input');
    ta.value = 'Start. End.';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await tapLiveDictation(page, 6);
  await waitRecording(page, 'C');
  await pollUntil(page, liveWordCount, undefined, { timeout: 8_000, label: 'C: no live words' });
  await page.evaluate(() => { const ta = document.getElementById('composer-input'); ta.focus(); });
  await page.keyboard.press('End');
  const before = await page.evaluate(() => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length);
  await pollUntil(page, (n) => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length > n,
    before, { timeout: 8_000, label: 'C: no live words after the move' });
  bridge.silent = true;
  await page.waitForTimeout(1_200);
  await clickRow(page, CHAT_B);
  bridge.silent = false;
  await settleAt(page, 'LF-B-SEED');
  await waitDictationOver(page, 'C');
  const finC = bridge.finishes.at(-1);
  const n = Math.ceil(finC.seq / FRAMES_PER_WORD);
  await pollUntil(page, async ([a, k]) => ((await (await import('/build/composerDrafts.mjs')).getDraft(a)).match(/\bw\d+\b/gi) || []).length >= k,
    [CHAT_A, n], { timeout: 15_000, label: 'C: the words spoken while behind never reached the origin\'s draft' });
  const draftC = await draftFor(page, CHAT_A);
  const got = wordsIn(draftC);
  assert(got.length === n && [...got].sort((x, y) => x - y).every((k, i) => k === i + 1), `C: every word once: "${draftC}"`);
  assert(/^Start\. w1\b/i.test(draftC) && /End\. w\d+/.test(draftC), `C: words at both carets: "${draftC}"`);
  log(`C ✓ two carets, switched while behind: all ${n} words in the origin's draft, each at its caret`);
  await resetServerSettings(page, { dictateRealtime: true });
}
