// Settings › Agent › Memory (the Parley box): one row with the embedding model
// in use, the bank's size, a change in progress, and ONE control.
//
//   1  a re-index in progress: the summary says what and how far, with a
//      progress bar; the control is Cancel; the row refreshes itself (polled)
//   2  Cancel posts to the box and the row comes back to Change, saying the
//      change was cancelled and what memory still uses
//   3  Change opens the Memory step alone (manage mode, no step numbers); on a
//      box with a usable GPU the GPU option is offered and recommended
//   4  a bank whose vectors are not the model's in use is an error row
//   5  not a box (no memory part): no Memory row
import { waitForReady, openSettingsSection, assert, pollUntil } from './lib.mjs';
import { W, CARD, wizardOpen, onStep, cardText } from './setup-wizard-lib.mjs';
import { memoryState, serveMemory } from './setup-wizard-memory.mjs';

export const NAME = 'settings-memory-embeddings';
export const DESCRIPTION = 'Settings › Agent › Memory row (Parley box): model + bank, re-index progress with Cancel, Change opens the Memory step, GPU recommended when usable, mismatch';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false }); }

const ROW = '#settings-group-agent .row[data-setup-row="memory"]';
const GPU = { option: 'gpu', label: 'On this computer (GPU)', model: 'Qwen3-Embedding-4B', dims: 2000 };
const CPU = { option: 'cpu', label: 'On this computer (CPU)', model: 'BAAI/bge-small-en-v1.5', dims: 384 };

export default async function run({ page, log, mock }) {
  const now = () => Math.floor(Date.now() / 1000);
  const s = { posts: [], cancels: 0, polls: 0, job: null };
  s.job = { id: 'j2', phase: 'staging', mode: 'reindex', target: GPU, previous: CPU, progress: { done: 400, total: 1234, rate: 60 }, eta_s: 14 };
  s.st = memoryState({ gpu: true, job: s.job });
  s.tick = () => {
    if (s.job?.phase === 'staging') {
      s.polls += 1;
      s.job.progress.done = Math.min(1200, s.job.progress.done + 100);
      s.st = memoryState({ gpu: true, job: s.job });
    }
    return s.st;
  };
  s.onCancel = () => {
    s.job = { ...s.job, phase: 'cancelled', finished_at: now(), message: 'Cancelled; memory keeps its current model' };
    s.st = memoryState({ gpu: true, job: s.job });
  };
  s.onChoose = () => ({ status: 400, body: { error: { message: 'not in this scenario' } } });
  await serveMemory(page, mock, s);

  await waitForReady(page);
  await openSettingsSection(page, 'agent');

  // ── 1 ────────────────────────────────────────────────────────────────
  await page.waitForSelector(ROW, { timeout: 10_000 });
  const row = await page.$eval(ROW, (r) => ({ label: r.querySelector('label')?.textContent, hint: r.querySelector('[data-role="setup-summary"]')?.textContent,
    control: [...r.querySelectorAll('.row-control button')].map((b) => b.textContent), bar: !!r.querySelector('[data-role="memory-progress"]'),
    anatomy: [...r.children].map((c) => c.className).join(), status: r.dataset.status }));
  assert(row.label === 'Memory' && row.anatomy === 'row-text,row-control' && row.control.join() === 'Cancel' && row.bar && row.status === 'ready', `the row: ${JSON.stringify(row)}`);
  assert(/^On this computer \(CPU\) · BAAI\/bge-small-en-v1\.5 · 384 dims · 1,234 memories\. Re-indexing with On this computer \(GPU\): \d[\d,]* of 1,234 memories \(\d+%\)/.test(row.hint), `summary: ${row.hint}`);
  const first = await page.$eval(`${ROW} [data-role="memory-progress"]`, (b) => b.value);
  await pollUntil(page, ([sel, v]) => (document.querySelector(`${sel} [data-role="memory-progress"]`)?.value ?? 0) > v, [ROW, first], { label: 'the bar moves (the row polls)' });
  log('re-index in progress: summary, bar, Cancel; refreshes itself ✓');

  // ── 2 ────────────────────────────────────────────────────────────────
  await page.click(`${ROW} [data-role="memory-cancel"]`);
  await pollUntil(page, (sel) => /Cancelled; memory still uses On this computer \(CPU\)/.test(document.querySelector(`${sel} [data-role="setup-summary"]`)?.textContent || ''), ROW, { label: 'the row says it was cancelled' });
  assert(s.cancels === 1, 'one cancel request');
  assert(await page.$eval(ROW, (r) => [...r.querySelectorAll('.row-control button')].map((b) => b.textContent).join()) === 'Change', 'back to Change');
  assert(!(await page.$(`${ROW} [data-role="memory-progress"]`)), 'no bar once nothing runs');
  log('Cancel → cancelled, Change again ✓');

  // ── 3 ────────────────────────────────────────────────────────────────
  await page.click(`${ROW} [data-role="setup-change"]`);
  await wizardOpen(page);
  await onStep(page, 'memory', 'options');
  const text = await cardText(page);
  assert(/^Memory$/m.test(text) && !/Step \d of/.test(text) && await page.$eval(W, (o) => o.dataset.mode) === 'manage', `manage mode: ${text.slice(0, 160)}`);
  const gpu = await page.$eval(`${CARD} .setup-option[data-option="gpu"]`, (o) => ({ tag: o.tagName, disabled: o.getAttribute('aria-disabled'), rec: !!o.querySelector('[data-role="recommended"]'), text: o.textContent }));
  const cpu = await page.$eval(`${CARD} .setup-option[data-option="cpu"]`, (o) => ({ rec: !!o.querySelector('[data-role="recommended"]'), on: o.dataset.connected }));
  assert(gpu.tag === 'BUTTON' && gpu.disabled === null && gpu.rec && /NVIDIA GeForce RTX 4090/.test(gpu.text), `GPU offered and recommended: ${JSON.stringify(gpu)}`);
  assert(!cpu.rec && cpu.on === '1', `CPU in use, not recommended on a GPU box: ${JSON.stringify(cpu)}`);
  assert(await page.$eval(`${CARD} .setup-groups`, (g) => g.getAttribute('role') === 'radiogroup'
    && [...g.querySelectorAll('[role="radio"][aria-checked="true"]')].map((r) => r.dataset.option).join() === 'cpu'), 'Settings › Memory is the same choose-one list');
  await page.click(`${CARD} .setup-foot button`);
  await page.waitForFunction((sel) => document.querySelector(sel)?.hidden !== false, W, { timeout: 8_000, polling: 100 });
  log('Change opens the Memory step alone; GPU recommended when usable ✓');

  // ── 4 ────────────────────────────────────────────────────────────────
  s.job = null;
  s.st = { ...memoryState({ gpu: false }), bank: { memories: 120339, dims: 2000, mismatch: true } };
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('parley:setup-changed')));
  await pollUntil(page, (sel) => document.querySelector(sel)?.dataset.status === 'error', ROW, { label: 'mismatch makes the row an error' });
  assert(/120,339 memories/.test(await page.$eval(`${ROW} [data-role="setup-summary"]`, (h) => h.textContent)), 'the bank size is shown');
  log('vectors from another model: error row ✓');

  // ── 5 ────────────────────────────────────────────────────────────────
  mock.setMemory(null);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('parley:setup-changed')));
  await pollUntil(page, (sel) => !document.querySelector(sel), ROW, { label: 'no Memory row without a box' });
  log('not a box: no Memory row ✓');
}
