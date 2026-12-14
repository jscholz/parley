// Settings › Skills (2026-12-14) — the agent's skills from
// /api/parley/skills, searchable, grouped by category; a row opens the
// skill's SKILL.md.
//
//   1. Every skill is listed under its category (uncategorised last, as
//      "Other"); a disabled skill is tagged Off; a skill hermes manages is
//      tagged with where it came from.
//   2. Typing in the search box narrows the list (name, description or
//      category; case-insensitive), keeps the focus in the box, and says so
//      when nothing matches; clearing it brings everything back.
//   3. A row opens the SKILL.md rendered as markdown, frontmatter apart;
//      the user's own skill offers Edit, a built-in one is marked
//      Read-only with the reason and has no Edit.
import { waitForReady, pollUntil, assert, shot } from './lib.mjs';
import { SKILLS, agentFiles, openSection, toSectionTop } from './fixtures/insights.mjs';

export const NAME = 'settings-skills';
export const DESCRIPTION = 'Settings › Skills: grouped by category, live search, a row opens SKILL.md; only the user\'s own skills offer Edit';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

export function MOCK_SETUP(mock) {
  mock.setSkills(structuredClone(SKILLS));
  mock.setAgentFiles(agentFiles());
}

const listed = () => [...document.querySelectorAll('#skills-groups .ins-group')].map((g) => `${g.dataset.group}: ${[...g.querySelectorAll('.skill-row')].map((r) => r.dataset.skill).join(',')}`);
const shownNames = (want) => [...document.querySelectorAll('#skills-groups .skill-row')].map((r) => r.dataset.skill).join() === want;

export default async function run({ page, log }) {
  await waitForReady(page);
  await openSection(page, 'skills');
  await page.waitForSelector('#skills-groups .skill-row', { timeout: 8_000 });

  // 1. grouped, tagged.
  const groups = await page.evaluate(listed);
  assert(JSON.stringify(groups) === JSON.stringify(['productivity: meeting-transcript-ingest', 'research: arxiv,polymarket',
    'user-skills: gog,slack-api,whatsapp-bridge', 'Other: plan']), `groups: ${JSON.stringify(groups)}`);
  assert((await page.getAttribute('#skills-search', 'placeholder')) === 'Search 7 skills', 'the search box says how many there are');
  const tags = await page.$$eval('#skills-groups .skill-row', (rows) => Object.fromEntries(rows.map((r) => [r.dataset.skill, [...r.querySelectorAll('.ins-tag')].map((t) => t.textContent).join('+')])));
  assert(tags['whatsapp-bridge'] === 'Off' && tags.arxiv === 'Built in' && tags.polymarket === 'From the hub' && tags['meeting-transcript-ingest'] === 'External folder' && tags.gog === '',
    `tags: ${JSON.stringify(tags)}`);
  await toSectionTop(page, 'skills');
  await shot(page, 'skills-list');
  log('grouped by category with Off / origin tags ✓');

  // 2. search.
  await page.click('#skills-search');
  await page.keyboard.type('SLACK');
  await pollUntil(page, shownNames, 'slack-api', { label: 'search by name did not narrow the list' });
  assert(await page.evaluate(() => document.activeElement?.id === 'skills-search'), 'typing keeps the focus in the search box');
  await shot(page, 'skills-search');
  await page.fill('#skills-search', 'papers');
  await pollUntil(page, shownNames, 'arxiv', { label: 'search by description did not narrow the list' });
  await page.fill('#skills-search', 'user-');
  await pollUntil(page, shownNames, 'gog,slack-api,whatsapp-bridge', { label: 'search by category did not narrow the list' });
  await page.fill('#skills-search', 'zzzz');
  await pollUntil(page, () => document.querySelector('#skills-groups [data-role="empty"]')?.textContent === 'No skill matches "zzzz"' && !document.querySelector('#skills-groups .skill-row'),
    null, { label: 'no empty state for a search with no matches' });
  await page.fill('#skills-search', '');
  await pollUntil(page, () => document.querySelectorAll('#skills-groups .skill-row').length === 7, null, { label: 'clearing the search did not restore the list' });
  log('search narrows by name, description and category; empty state; clears ✓');

  // 3. a row opens SKILL.md.
  await page.click('#skills-groups .skill-row[data-skill="gog"]');
  await page.waitForSelector('#skills-file-view[data-mode="view"] [data-role="file-body"]', { timeout: 8_000 });
  const mine = await page.$eval('#skills-file-view', (v) => ({
    title: v.querySelector('.file-title')?.textContent, front: v.querySelector('.file-front')?.textContent,
    heading: v.querySelector('.file-markdown h1')?.textContent, code: !!v.querySelector('.file-markdown pre'), bold: v.querySelector('.file-markdown strong')?.textContent,
    edit: !!v.querySelector('[data-role="edit"]'), readOnly: !!v.querySelector('[data-role="read-only"]'), listHidden: document.getElementById('skills-list-view')?.hidden,
  }));
  assert(mine.title === 'gog' && /^name: gog/.test(mine.front || '') && mine.heading === 'gog' && mine.code && mine.bold === 'search', `SKILL.md rendered: ${JSON.stringify(mine)}`);
  assert(mine.edit && !mine.readOnly && mine.listHidden, `own skill offers Edit: ${JSON.stringify(mine)}`);
  await shot(page, 'skill-view');
  await page.click('#skills-file-view [data-role="back"]');
  await pollUntil(page, () => !document.getElementById('skills-list-view')?.hidden && document.getElementById('skills-file-view')?.hidden, null, { label: 'back did not return to the list' });

  await page.click('#skills-groups .skill-row[data-skill="arxiv"]');
  await page.waitForSelector('#skills-file-view[data-file="skill:arxiv"][data-mode="view"] [data-role="file-body"]', { timeout: 8_000 });
  const builtin = await page.$eval('#skills-file-view', (v) => ({
    edit: !!v.querySelector('[data-role="edit"]'), readOnly: v.querySelector('[data-role="read-only"]')?.textContent, reason: v.querySelector('.file-reason')?.textContent,
    tags: [...v.querySelectorAll('.file-title-row .ins-tag')].map((t) => t.textContent).join('+'),
  }));
  assert(!builtin.edit && builtin.readOnly === 'Read-only' && /replaced on update/.test(builtin.reason || '') && builtin.tags === 'Built in+Read-only', `built-in skill is read-only: ${JSON.stringify(builtin)}`);
  await shot(page, 'skill-view-readonly');
  log('a row opens SKILL.md; only the user\'s own skill can be edited ✓');
}
