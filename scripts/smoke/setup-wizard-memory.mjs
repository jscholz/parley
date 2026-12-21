// The Parley box's Memory step: how long-term memory embeds text, rendered
// from the catalogue the box's embedding tool declares (the mock plays the tool
// behind /api/parley/setup/status's `memory` part, /api/parley/setup/memory and
// /api/parley/memory/embeddings). The owner, 2026-12-20: "Do NOT force a
// downgrade of embedding models: the choice is part of install. On a machine
// with a GPU, recommend what redacted does; without one, the CPU model."
//
//   1  after Voice, before Notifications (Step 3 of 4); groups in order; the CPU
//      option is in use and recommended; the GPU option is NOT offered on a box
//      without one (a disabled row with the server's reason); the model that
//      extracts facts is shown read-only and says it follows the model step
//   2  "An embedding server you already run": the form has the server's fields;
//      a refusal (vectors too long for the index) shows the server's sentence
//   3  a good server with memories in the bank asks first ("N memories will be
//      re-indexed … about X"); Re-index and switch posts the decision; the step
//      shows the change's progress (polled) until it is done, and the card
//      becomes "In use"
//   4  a saved cloud key is one tap ("Use the saved key"), no typing
//   5  the summary has a Memory line
// (A box with a usable GPU, and Settings › Agent › Memory: settings-memory-embeddings.)
import { waitForReady, assert } from './lib.mjs';
import { CARD, wizardOpen, onStep, cardText } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-memory';
export const DESCRIPTION = 'Setup wizard Memory step (Parley box): catalogue-driven embedding options, GPU only when usable, extraction model shown, re-index confirm + progress, saved cloud key';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: true }); }

const CPU = { option: 'cpu', label: 'On this computer (CPU)', model: 'BAAI/bge-small-en-v1.5', dims: 384 };
const SERVER = { option: 'server', label: 'Your embedding server', model: 'qwen3-embedding-4b', dims: 2000, base_url: 'http://127.0.0.1:8012/v1' };

export function memoryState({ gpu = false, active = CPU, job = null, memories = 1234, keySaved = true } = {}) {
  const st = (id) => (job && job.target?.option === id && !['done', 'failed', 'cancelled'].includes(job.phase) ? 'pending' : active.option === id ? 'current' : null);
  return {
    available: true, enabled: true, managed_by_env: false, active,
    bank: { memories, dims: active.dims, mismatch: false }, job,
    gpu: gpu ? { visible: true, usable: true, name: 'NVIDIA GeForce RTX 4090, 24564 MiB' } : { visible: false, usable: false, detail: 'No NVIDIA GPU is visible to the box.' },
    options: [
      { id: 'cpu', group: 'this-computer', label: 'On this computer (CPU)', kind: 'endpoint', fields: [], available: true,
        description: 'BAAI/bge-small-en-v1.5, built into the box: nothing leaves this computer. English, 384 dimensions.',
        state: st('cpu'), recommended: !gpu, key_saved: false, dims: 384 },
      { id: 'gpu', group: 'this-computer', label: 'On this computer (GPU)', kind: 'endpoint', fields: [], available: gpu,
        description: 'Qwen3-Embedding-4B on your graphics card, shortened to 2000 dimensions: better recall, many languages. Downloads a 3.3 GB model once.',
        state: st('gpu'), recommended: gpu, key_saved: false, dims: 2000,
        ...(gpu ? { note: 'NVIDIA GeForce RTX 4090, 24564 MiB' } : { note: 'No usable GPU', caveats: ['No NVIDIA GPU is visible to the box.'] }) },
      { id: 'server', group: 'elsewhere', label: 'An embedding server you already run', kind: 'endpoint', available: true,
        description: 'Any OpenAI-compatible /embeddings endpoint: llama.cpp, Ollama, vLLM, text-embeddings-inference, another machine\'s embedding router.',
        fields: [
          { name: 'base_url', label: 'Base URL', type: 'url', required: true, placeholder: 'http://127.0.0.1:8012/v1' },
          { name: 'model', label: 'Model', type: 'text', required: true, placeholder: 'qwen3-embedding-4b' },
          { name: 'api_key', label: 'API key (optional)', type: 'secret', required: false },
          { name: 'dimensions', label: 'Dimensions (optional)', type: 'text', required: false, placeholder: 'read from the server' },
        ],
        caveats: ['At most 2000 dimensions (the memory index\'s limit). The text of your memories is sent to this server.'],
        state: st('server'), recommended: false, key_saved: false },
      { id: 'openai', group: 'cloud', label: 'OpenAI', kind: 'api-key', available: true,
        description: 'OpenAI\'s embedding API. The text of your memories and of each recall is sent to OpenAI.',
        fields: [{ name: 'api_key', label: 'OpenAI API key', type: 'secret', required: true, help_url: 'https://platform.openai.com/api-keys' }],
        model_choices: ['text-embedding-3-small', 'text-embedding-3-large'], default_model: 'text-embedding-3-small',
        state: st('openai'), recommended: false, key_saved: false },
      { id: 'openrouter', group: 'cloud', label: 'OpenRouter', kind: 'api-key', available: true,
        description: 'OpenRouter\'s embedding API. The text of your memories and of each recall is sent to OpenRouter.',
        fields: [{ name: 'api_key', label: 'OpenRouter API key', type: 'secret', required: true, help_url: 'https://openrouter.ai/keys' }],
        model_choices: ['qwen/qwen3-embedding-4b', 'openai/text-embedding-3-small'], default_model: 'qwen/qwen3-embedding-4b',
        state: st('openrouter'), recommended: false, key_saved: keySaved },
    ],
  };
}

const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** Serve the box's memory tool: status (also inside the setup document, through
 *  the mock agent), choose, cancel. */
export async function serveMemory(page, mock, s) {
  mock.setMemory(() => s.tick());
  await page.route('**/api/parley/memory/embeddings', (route) => json(route, 200, s.tick()));
  await page.route('**/api/parley/memory/embeddings/cancel', (route) => { s.cancels += 1; s.onCancel?.(); json(route, 200, { ok: true, cancelled: true }); });
  await page.route('**/api/parley/setup/memory', (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    s.posts.push(body);
    const r = s.onChoose(body);
    json(route, r.status || 200, r.body);
  });
}

export default async function run({ page, log, mock }) {
  const now = () => Math.floor(Date.now() / 1000);
  const s = { posts: [], cancels: 0, polls: 0, st: memoryState(), job: null };
  s.tick = () => {
    if (s.job && s.job.phase === 'staging') {
      s.polls += 1;
      s.job.progress.done = Math.min(1234, s.job.progress.done + 400);
      s.job.eta_s = Math.max(0, (1234 - s.job.progress.done) / 40);
      if (s.job.progress.done >= 1234 && s.polls > 3) {
        s.job = { ...s.job, phase: 'done', finished_at: now(), message: 'Memory now uses Your embedding server.' };
        s.st = memoryState({ active: SERVER, job: s.job });
        return s.st;
      }
      s.st = memoryState({ job: s.job });
    }
    return s.st;
  };
  s.onChoose = (b) => {
    if (b.option_id === 'server' && b.values?.base_url === 'http://127.0.0.1:8993/v1') {
      return { status: 400, body: { error: { message: 'The server returns 2560-dimension vectors; memory\'s index holds at most 2000. Enter 2000 (or less) in Dimensions if the server can shorten its vectors.' } } };
    }
    if (b.option_id === 'server' && !b.reindex) {
      return { body: { ok: false, needs_confirm: { kind: 'reindex', count: 1234, eta_s: 31, confirm: 'tok-issued-by-box-1',
        message: '1,234 memories will be re-indexed with the new model; this takes under a minute. Memory keeps working on the current model until it is done.',
        actions: [{ id: 'rebuild', label: 'Re-index and switch', primary: true }] } } };
    }
    if (b.option_id === 'server') {
      s.job = { id: 'j1', phase: 'staging', mode: 'reindex', target: SERVER, previous: CPU, progress: { done: 0, total: 1234, rate: 40 }, eta_s: 31 };
      s.st = memoryState({ job: s.job });
      return { body: { ok: true, changed: true, job: s.job, message: 'Re-indexing 1,234 memories to Your embedding server. Settings › Agent › Memory shows the progress.' } };
    }
    if (b.option_id === 'openrouter') {
      return { body: { ok: true, changed: true, message: 'Re-indexing 1,234 memories to OpenRouter.' } };
    }
    return { status: 400, body: { error: { message: 'unexpected' } } };
  };
  await serveMemory(page, mock, s);

  await waitForReady(page);
  await wizardOpen(page);
  await page.click(`${CARD} .setup-option[data-option="openai"]`);
  await onStep(page, 'chat', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-proj-good');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'speech');
  assert(/Step 2 of 4/.test(await cardText(page)), 'four numbered steps on a box: model, voice, memory, notifications');
  await page.click(`${CARD} [data-role="skip"]`);

  // ── 1 ────────────────────────────────────────────────────────────────
  await onStep(page, 'memory', 'options');
  const head = await cardText(page);
  assert(/Step 3 of 4/.test(head) && /^Memory$/m.test(head), `the step header: ${head.slice(0, 120)}`);
  assert(/Extracts facts\s*Your chat model: OpenAI · gpt-6-astra/.test(head) && /It follows the model step/.test(head), `the extraction model, read-only: ${head.slice(0, 500)}`);
  assert(/Embeds\s*On this computer \(CPU\) · BAAI\/bge-small-en-v1\.5 · 384 dims · 1,234 memories/.test(head), 'what embeds now, and the bank');
  const groups = await page.$$eval(`${CARD} .setup-group`, (els) => els.map((g) => ({ id: g.dataset.group, title: g.querySelector('.setup-group-title')?.textContent,
    rows: [...g.querySelectorAll('.setup-option')].map((o) => ({ id: o.dataset.option, disabled: o.getAttribute('aria-disabled') === 'true',
      rec: !!o.querySelector('[data-role="recommended"]'), on: o.dataset.connected || null, tag: o.querySelector('.setup-option-tag')?.textContent || null,
      saved: o.dataset.role === 'use-saved', role: o.getAttribute('role'), checked: o.getAttribute('aria-checked'), text: o.textContent })) })));
  assert(groups.map((g) => `${g.id}:${g.title}`).join('|') === 'this-computer:On this computer|elsewhere:Your own server|cloud:A cloud key', `groups: ${JSON.stringify(groups.map((g) => g.title))}`);
  const [cpu, gpu] = groups[0].rows;
  assert(cpu.id === 'cpu' && cpu.rec && cpu.on === '1' && /In use/.test(cpu.text), `CPU is in use and recommended: ${JSON.stringify(cpu)}`);
  // Exactly one embedding source: a radio group, one row checked (box feedback round 1).
  assert(await page.$eval(`${CARD} .setup-groups`, (g) => g.getAttribute('role')) === 'radiogroup', 'the options are one radio group');
  const all = groups.flatMap((g) => g.rows);
  assert(all.every((r) => r.role === 'radio') && all.filter((r) => r.checked === 'true').map((r) => r.id).join() === 'cpu', `one checked radio, the CPU: ${JSON.stringify(all.map((r) => [r.id, r.role, r.checked]))}`);
  assert(/exactly one embedding source/.test(head), `the intro says one source: ${head.slice(0, 300)}`);
  assert(gpu.id === 'gpu' && gpu.disabled && gpu.tag === 'No usable GPU' && /No NVIDIA GPU is visible to the box/.test(gpu.text) && !gpu.rec, `GPU not offered without one: ${JSON.stringify(gpu)}`);
  await page.click(`${CARD} .setup-option[data-option="gpu"]`, { force: true });   // a disabled radio: a forced tap must do nothing
  await page.waitForTimeout(200);
  assert(await page.$eval(CARD, (c) => c.dataset.view) === 'options' && !s.posts.length, 'the GPU row is inert');
  assert(await page.$$eval(`${CARD} input`, (i) => i.length) === 0, 'no fields on the list');
  log('step 3 of 4: groups, CPU in use + recommended, GPU not offered, extraction model shown ✓');

  // ── 2 ────────────────────────────────────────────────────────────────
  await page.click(`${CARD} .setup-option[data-option="server"]`);
  await onStep(page, 'memory', 'form');
  const names = await page.$$eval(`${CARD} input`, (i) => i.map((x) => `${x.name}:${x.type}`));
  assert(names.join(',') === 'base_url:url,model:text,api_key:password,dimensions:text', `the server form: ${names}`);
  await page.fill(`${CARD} input[name="base_url"]`, 'http://127.0.0.1:8993/v1');
  await page.fill(`${CARD} input[name="model"]`, 'big');
  await page.click(`${CARD} [data-role="connect"]`);
  await page.waitForFunction((sel) => /2560-dimension vectors/.test(document.querySelector(`${sel} .setup-status`)?.textContent || ''), CARD, { timeout: 8_000, polling: 100 });
  log('a server whose vectors are too long: the server\'s own sentence ✓');

  // ── 3 ────────────────────────────────────────────────────────────────
  await page.fill(`${CARD} input[name="base_url"]`, 'http://127.0.0.1:8012/v1');
  await page.fill(`${CARD} input[name="model"]`, 'qwen3-embedding-4b');
  await page.click(`${CARD} [data-role="connect"]`);
  await page.waitForSelector(`${CARD} [data-role="memory-confirm"]`, { timeout: 8_000 });
  const confirm = await page.$eval(`${CARD} [data-role="memory-confirm"]`, (b) => ({ text: b.textContent, buttons: [...b.querySelectorAll('button')].map((x) => x.textContent) }));
  assert(/1,234 memories will be re-indexed/.test(confirm.text) && /under a minute/.test(confirm.text), `the warning says how many and how long: ${confirm.text}`);
  assert(confirm.buttons.join('|') === 'Cancel|Re-index and switch', `buttons: ${confirm.buttons}`);
  assert(await page.$eval(`${CARD} [data-role="connect"]`, (b) => b.disabled), 'Use this waits for the decision');
  assert(s.posts.length === 2 && !s.posts[1].reindex, 'nothing decided yet');
  await page.click(`${CARD} [data-role="memory-confirm"] [data-decision="rebuild"]`);
  await onStep(page, 'memory', 'options');
  assert(s.posts[2].reindex === 'rebuild' && s.posts[2].values.base_url === 'http://127.0.0.1:8012/v1', `the decision is posted: ${JSON.stringify(s.posts[2])}`);
  assert(s.posts[2].confirm === 'tok-issued-by-box-1', `the decision echoes the box's confirm token (review finding 3): ${JSON.stringify(s.posts[2])}`);
  await page.waitForFunction((sel) => /Re-indexing with Your embedding server: \d[\d,]* of 1,234 memories/.test(document.querySelector(`${sel} [data-role="memory-job"]`)?.textContent || ''), CARD, { timeout: 8_000, polling: 100 });
  assert(await page.$eval(`${CARD} .setup-option[data-option="server"]`, (o) => o.dataset.connected) === 'pending', 'the server card says Switching while it runs');
  assert(await page.$(`${CARD} [data-role="memory-job"] progress`), 'a progress bar');
  await page.waitForFunction((sel) => document.querySelector(`${sel} .setup-option[data-option="server"]`)?.dataset.connected === '1', CARD, { timeout: 15_000, polling: 200 });
  const done = await cardText(page);
  assert(/Memory now uses Your embedding server\./.test(done) && /Embeds\s*Your embedding server · qwen3-embedding-4b · 2000 dims/.test(done), `done: ${done.slice(0, 400)}`);
  assert(s.polls >= 3, `progress was polled (${s.polls})`);
  log('re-index asked first, decision posted, progress polled to done, card in use ✓');

  // ── 4 ────────────────────────────────────────────────────────────────
  assert(await page.$eval(`${CARD} .setup-groups`, (g) => [...g.querySelectorAll('[role="radio"][aria-checked="true"]')].map((r) => r.dataset.option).join()) === 'server',
    'switching moved the one checked radio to the server');
  const use = await page.$(`${CARD} .setup-option[data-option="openrouter"][data-role="use-saved"]`);
  assert(use && /Key saved/.test(await use.textContent()), 'a saved OpenRouter key is one tap');
  await use.click();
  await page.waitForFunction((sel) => /Re-indexing 1,234 memories to OpenRouter/.test(document.querySelector(sel)?.textContent || ''), CARD, { timeout: 8_000, polling: 100 });
  const last = s.posts[s.posts.length - 1];
  assert(last.option_id === 'openrouter' && Object.keys(last.values).length === 0, `nothing typed: ${JSON.stringify(last)}`);
  log('saved cloud key: one tap ✓');

  // ── 5 ────────────────────────────────────────────────────────────────
  await page.click(`${CARD} [data-role="continue"]`);
  await page.waitForFunction((sel) => { const st = document.querySelector(sel)?.dataset.step; return st === 'notifications' || st === 'done'; }, CARD, { timeout: 10_000, polling: 100 });
  if (await page.$eval(CARD, (c) => c.dataset.step) === 'notifications') await page.click(`${CARD} .setup-foot button:first-child`);
  await onStep(page, 'done', 'done');
  const summary = await page.$$eval(`${CARD} .setup-summary-row`, (rows) => rows.map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
  assert(summary.some((l) => /^Memory Your embedding server · qwen3-embedding-4b · 2000 dims$/.test(l)), `summary: ${JSON.stringify(summary)}`);
  log('summary has the Memory line ✓');
}
