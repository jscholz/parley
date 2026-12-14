// Shared data for the Settings › Tasks / Usage / Skills / Memory scenarios.
// Not a scenario (the runner only scans scripts/smoke/*.mjs).

const hours = (n) => new Date(Date.now() + n * 3600_000).toISOString();

const job = (id, name, over = {}) => ({
  id, name, schedule: '0 8 * * *', enabled: true, state: 'scheduled', next_run_at: hours(26), last_run_at: null,
  last_status: null, last_error: null, prompt: `Prompt for ${name}`, deliver: 'origin', model: '', provider: '', skills: [],
  origin: { platform: 'parley', chat_id: `chat-${id}`, label: `parley:chat-${id}` }, last_run: null, ...over,
});

/** Seven jobs that land in every group and every filter. Times are relative to
 *  now, so "Later today" / "Tomorrow" depend on the hour: scenarios assert on
 *  the groups that do not (Ran recently, Later, Paused) and on the counts. */
export function taskJobs() {
  return [
    job('brief', 'Morning brief', { schedule: '0 8,20 * * *', next_run_at: hours(3), last_run_at: hours(-7 / 60), last_status: 'ok',
      prompt: 'Summarise overnight email, Slack and calendar changes.\nLead with anything that needs a decision today.', skills: ['gog', 'comms-sweep'] }),
    job('sweep', 'Comms sweep', { schedule: 'every 30m', next_run_at: hours(0.4), last_run_at: hours(-0.1), last_status: 'ok' }),
    job('sync', 'Workbook sync', { schedule: '30 6 * * *', next_run_at: hours(20), last_run_at: hours(-2), last_status: 'error',
      last_error: "delivery platform 'sidekick' is not a known cron delivery target", deliver: 'sidekick:old', origin: null }),
    job('press', 'Press radar', { schedule: '45 3 * * 1-5', next_run_at: hours(30) }),
    job('recap', 'Weekly recap', { schedule: '0 17 * * 5', next_run_at: hours(24 * 4), model: 'gpt-5.6-sol' }),
    job('backup', 'Backup check', { schedule: '15 2 * * *', enabled: false, state: 'paused', next_run_at: null, last_run_at: hours(-30), last_status: 'ok' }),
    job('digest', 'Investor digest', { schedule: '0 9 1 * *', enabled: false, state: 'paused', next_run_at: null }),
  ];
}

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** A usage report for `days`: deterministic numbers, a quiet day every 6th, optional cost. */
export function usageReport(days, { cost = false } = {}) {
  const today = new Date();
  const daily = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    if (i % 6 === 4) continue;   // nothing ran that day
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const wave = 1 + ((i * 7) % 5) / 4;
    const input = Math.round(310_000 * wave); const output = Math.round(42_000 * wave); const cache = Math.round(1_450_000 * wave);
    daily.push({ day: dayKey(d), input_tokens: input, output_tokens: output, cache_read_tokens: cache, reasoning_tokens: 0,
      estimated_cost: cost ? Number((wave * 1.37).toFixed(2)) : 0, actual_cost: 0, sessions: 3 + (i % 4), api_calls: 40 + i });
  }
  const sum = (k) => daily.reduce((n, d) => n + d[k], 0);
  const totals = { input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'), cache_read_tokens: sum('cache_read_tokens'),
    reasoning_tokens: 0, estimated_cost: Number(sum('estimated_cost').toFixed(2)), actual_cost: 0, sessions: sum('sessions'), api_calls: sum('api_calls') };
  const part = (f) => ({ input_tokens: Math.round(totals.input_tokens * f), output_tokens: Math.round(totals.output_tokens * f),
    cache_read_tokens: Math.round(totals.cache_read_tokens * f), reasoning_tokens: 0, estimated_cost: Number((totals.estimated_cost * f).toFixed(2)),
    actual_cost: 0, sessions: Math.round(totals.sessions * f), api_calls: Math.round(totals.api_calls * f) });
  return {
    object: 'usage', period_days: days, daily, totals,
    by_model: [
      { model: 'gpt-6-astra', provider: 'openai-codex', ...part(0.72), last_used_at: 1797000000 },
      { model: 'qwen4-35b-a3b', provider: 'local', ...part(0.2), last_used_at: 1797000000 },
      { model: 'gpt-5.6-sol-mini', provider: 'openai-codex', ...part(0.08), last_used_at: 1797000000 },
    ],
  };
}

export const SKILLS = [
  { name: 'gog', description: 'Google Workspace from the command line: Gmail, Calendar, Drive, Docs and Sheets through the gog CLI.', category: 'user-skills', enabled: true, source: 'user', editable: true },
  { name: 'slack-api', description: 'Read and post to Slack with the Web API: channels, threads, search and file uploads.', category: 'user-skills', enabled: true, source: 'user', editable: true },
  { name: 'whatsapp-bridge', description: 'Send and read WhatsApp messages through the local bridge.', category: 'user-skills', enabled: false, source: 'user', editable: true },
  { name: 'arxiv', description: 'Search arXiv and fetch papers by id, with abstracts and PDF links.', category: 'research', enabled: true, source: 'bundled', editable: false },
  { name: 'polymarket', description: 'Look up prediction-market odds and their history.', category: 'research', enabled: true, source: 'hub', editable: false },
  { name: 'meeting-transcript-ingest', description: 'Turn a Parley meeting transcript into notes, decisions and follow-ups.', category: 'productivity', enabled: true, source: 'external', editable: false },
  { name: 'plan', description: 'Write a step-by-step plan before a long task and keep it current.', category: '', enabled: true, source: 'user', editable: true },
];

export const GOG_SKILL = `---
name: gog
description: Google Workspace from the command line.
---

# gog

Use the \`gog\` CLI for Gmail, Calendar and Drive.

## Search mail

\`\`\`bash
gog gmail search "from:kate newer_than:2d"
\`\`\`

- Prefer **search** over listing whole labels.
- Never send without showing the draft first.
`;

export const ARXIV_SKILL = `---
name: arxiv
description: Search arXiv and fetch papers by id.
---

# arxiv

Query the arXiv API and return the top results with abstracts.
`;

export const MEMORY_MD = 'Jonathan prefers short answers with the conclusion first.\n§\nThe R2 raise tracker lives in Notion under "VC Tracker".\n§\nGalatea is the active host; fontbrain is standby.';
export const USER_MD = 'Name: Jonathan. Based in London.\n§\nWorks on robotics; runs Parley daily on desktop and phone.';

export function agentFiles() {
  return {
    'memory:memory': { name: 'MEMORY.md', label: 'Agent notes', description: 'What the agent has learned: facts, preferences and lessons it keeps between chats.', content: MEMORY_MD, char_limit: 2200, path: '~/.hermes/memories/MEMORY.md' },
    'memory:user': { name: 'USER.md', label: 'About you', description: "The agent's profile of you.", content: USER_MD, char_limit: 1375, path: '~/.hermes/memories/USER.md' },
    'skill:gog': { content: GOG_SKILL, source: 'user', path: '~/.hermes/skills/user-skills/gog/SKILL.md' },
    'skill:arxiv': { content: ARXIV_SKILL, source: 'bundled', editable: false, path: '~/.hermes/skills/research/arxiv/SKILL.md' },
  };
}

/** Open Settings on one section, at either width. On a phone the drawer that holds the
 *  Settings button is closed and the sections are a folded stack: showSection (the nav
 *  button's handler, also what a deep link calls) unfolds the one asked for. */
export async function openSection(page, section) {
  await page.evaluate(() => (document.getElementById('sb-settings') || document.getElementById('btn-settings'))?.click());
  await page.waitForFunction(() => document.getElementById('settings')?.classList.contains('on'), null, { timeout: 5_000 });
  await page.evaluate((t) => { document.querySelector(`.settings-nav-btn[data-target="${t}"]`)?.click(); }, section);
  await page.waitForFunction((t) => {
    const g = document.querySelector(`.settings-group[data-section="${t}"]`);
    return !!g && !g.hidden && (window.innerWidth >= 700 || !g.classList.contains('folded'));
  }, section, { timeout: 5_000 });
}

/** Bring a section's top into view (phone: under the sheet's pinned header) — for screenshots. */
export async function toSectionTop(page, section) {
  await page.evaluate((t) => {
    const g = document.querySelector(`.settings-group[data-section="${t}"]`);
    if (window.innerWidth < 700) g?.scrollIntoView({ block: 'start' });
    else { const s = g?.closest('.settings-inner'); if (s) s.scrollTop = 0; }
  }, section);
}
