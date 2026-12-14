// Editing the agent's own files (2026-12-14): Settings › Memory lists the
// memory files and opens the same plain-text editor a skill's SKILL.md gets.
//
//   1. Memory lists both files with how full they are; one opens to its text.
//   2. Edit → type → Save PUTs {content, base_hash} (the hash the file was
//      opened with); the page returns to the saved text.
//   3. Unsaved text is not dropped silently: Cancel asks first ("Keep
//      editing" keeps it), and so does closing the panel with Escape.
//   4. The file changes elsewhere while it is being edited (the agent wrote
//      a memory): Save is refused with 409, the editor says it changed
//      elsewhere, keeps the text and disables Save; Reload (after a
//      confirm) shows the current version, and a save from there works.
//   5. A skill's SKILL.md saves the same way.
import { createHash } from 'node:crypto';
import { waitForReady, pollUntil, assert, shot } from './lib.mjs';
import { GOG_SKILL, MEMORY_MD, SKILLS, agentFiles, openSection, toSectionTop } from './fixtures/insights.mjs';

export const NAME = 'settings-file-edit';
export const DESCRIPTION = 'Memory files and SKILL.md: edit + save (compare-and-swap), 409 "changed elsewhere" keeps the text and offers Reload, unsaved edits are never dropped without asking';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

export function MOCK_SETUP(mock) {
  mock.setSkills(structuredClone(SKILLS));
  mock.setAgentFiles(agentFiles());
}

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const view = '#memory-file-view';
const mode = (want) => document.querySelector(want.view)?.dataset.mode === want.mode && (want.dirty === undefined || document.querySelector(want.view)?.dataset.dirty === want.dirty);
const dialog = () => document.querySelector('.sk-confirm-overlay')?.textContent || '';
const dialogButton = (page, label) => page.evaluate((l) => { [...document.querySelectorAll('.sk-confirm-overlay button')].find((b) => b.textContent === l)?.click(); }, label);
const noDialog = () => !document.querySelector('.sk-confirm-overlay');

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSection(page, 'memory-files');
  await page.waitForSelector('#memory-list-view .memory-row[data-memory="user"]', { timeout: 8_000 });

  // 1. the list and a file.
  const rows = await page.$$eval('#memory-list-view .memory-row', (els) => els.map((e) => `${e.querySelector('.ins-row-title')?.textContent} — ${e.querySelector('.ins-row-sub')?.textContent}`));
  assert(rows.length === 2 && /^Agent notes — MEMORY\.md · \d+ of 2,200 characters/.test(rows[0]) && /^About you — USER\.md · \d+ of 1,375 characters/.test(rows[1]), `memory files: ${JSON.stringify(rows)}`);
  await toSectionTop(page, 'memory-files');
  await shot(page, 'memory-list');
  await page.click('#memory-list-view .memory-row[data-memory="memory"]');
  await page.waitForSelector(`${view}[data-mode="view"] [data-role="file-body"]`, { timeout: 8_000 });
  assert((await page.textContent(`${view} .file-plain`)) === MEMORY_MD, 'the file is shown as written');
  assert(/of 2,200 characters$/.test(await page.textContent(`${view} [data-role="budget"]`)), 'the character budget is shown');
  await shot(page, 'memory-view');
  log('Memory lists the files; one opens to its text ✓');

  // 2. edit + save.
  await page.click(`${view} [data-role="edit"]`);
  await page.waitForSelector(`${view}[data-mode="edit"] [data-role="editor"]`, { timeout: 5_000 });
  assert(await page.$eval(`${view} [data-role="save"]`, (b) => b.disabled), 'Save is disabled until something changes');
  const v2 = `${MEMORY_MD}\n§\nPrefers 24-hour times.`;
  await page.fill(`${view} [data-role="editor"]`, v2);
  await pollUntil(page, mode, { view, mode: 'edit', dirty: 'true' }, { label: 'the editor never registered the edit' });
  await shot(page, 'memory-edit');
  await page.click(`${view} [data-role="save"]`);
  await pollUntil(page, mode, { view, mode: 'view' }, { label: 'a successful save did not return to the saved file' });
  let writes = mock.getAgentFileWrites();
  assert(writes.length === 1 && writes[0].key === 'memory:memory' && writes[0].status === 200 && writes[0].body.content === v2 && writes[0].body.base_hash === sha(MEMORY_MD),
    `save PUT {content, base_hash}: ${JSON.stringify(writes)}`);
  assert((await page.textContent(`${view} .file-plain`)) === v2, 'the saved text is on screen');
  log('Edit → Save sends the content with the hash it was opened at ✓');

  // 3. unsaved edits ask before they go.
  await page.click(`${view} [data-role="edit"]`);
  await page.waitForSelector(`${view}[data-mode="edit"] [data-role="editor"]`, { timeout: 5_000 });
  await page.fill(`${view} [data-role="editor"]`, `${v2}\nscratch`);
  await pollUntil(page, mode, { view, mode: 'edit', dirty: 'true' }, { label: 'the editor never registered the edit' });
  await page.click(`${view} [data-role="cancel"]`);
  await pollUntil(page, () => /Discard your changes\?/.test(document.querySelector('.sk-confirm-overlay')?.textContent || ''), null, { label: 'Cancel with unsaved text did not ask' });
  await shot(page, 'memory-discard-confirm');
  await dialogButton(page, 'Keep editing');
  await pollUntil(page, noDialog, null, { label: 'the confirm did not close' });
  assert((await page.inputValue(`${view} [data-role="editor"]`)) === `${v2}\nscratch`, '"Keep editing" keeps the text');
  await page.keyboard.press('Escape');
  await pollUntil(page, () => /Discard your changes\?/.test(document.querySelector('.sk-confirm-overlay')?.textContent || ''), null, { label: 'Escape with unsaved text did not ask' });
  assert(await page.evaluate(() => document.getElementById('settings')?.classList.contains('on')), 'the panel stays open while it asks');
  await dialogButton(page, 'Keep editing');
  await pollUntil(page, noDialog, null, { label: 'the confirm did not close' });
  assert(await page.evaluate(() => document.getElementById('settings')?.classList.contains('on')), '"Keep editing" keeps the panel open');
  assert((await page.inputValue(`${view} [data-role="editor"]`)) === `${v2}\nscratch`, 'and the text');
  assert(mock.getAgentFileWrites().length === 1, 'nothing was written by cancelling');
  log('Cancel and Escape ask before discarding; "Keep editing" keeps everything ✓');

  // 4. changed elsewhere → 409.
  const theirs = `${v2}\n§\nThe agent learned this meanwhile.`;
  mock.changeAgentFile('memory:memory', theirs);
  await page.click(`${view} [data-role="save"]`);
  await pollUntil(page, () => document.querySelector('#memory-file-view')?.dataset.conflict === 'true'
    && /changed elsewhere/.test(document.querySelector('#memory-file-view [data-role="editor-status"]')?.textContent || ''), null, { label: 'no "changed elsewhere" message on a 409' });
  writes = mock.getAgentFileWrites();
  assert(writes.length === 2 && writes[1].status === 409, `the stale save was refused: ${JSON.stringify(writes.map((w) => w.status))}`);
  assert(mock.getAgentFile('memory:memory').content === theirs, 'the other change was not overwritten');
  assert((await page.inputValue(`${view} [data-role="editor"]`)) === `${v2}\nscratch`, 'the text stays in the editor');
  assert(await page.$eval(`${view} [data-role="save"]`, (b) => b.disabled), 'Save is off until the file is reloaded');
  assert(await page.$eval(`${view} [data-role="reload"]`, (b) => !b.hidden), 'Reload is offered');
  await shot(page, 'memory-conflict');
  await page.click(`${view} [data-role="reload"]`);
  await pollUntil(page, () => /Load the current version\?/.test(document.querySelector('.sk-confirm-overlay')?.textContent || ''), null, { label: 'Reload did not ask before replacing the text' });
  await dialogButton(page, 'Discard and reload');
  await pollUntil(page, () => document.querySelector('#memory-file-view')?.dataset.mode === 'view' && !document.querySelector('#memory-file-view')?.dataset.conflict
    && /learned this meanwhile/.test(document.querySelector('#memory-file-view .file-plain')?.textContent || ''), null, { label: 'Reload did not show the current version' });
  await page.click(`${view} [data-role="edit"]`);
  await page.waitForSelector(`${view}[data-mode="edit"] [data-role="editor"]`, { timeout: 5_000 });
  await page.fill(`${view} [data-role="editor"]`, `${theirs}\nmine too`);
  await pollUntil(page, mode, { view, mode: 'edit', dirty: 'true' }, { label: 'the editor never registered the edit' });
  await page.click(`${view} [data-role="save"]`);
  await pollUntil(page, mode, { view, mode: 'view' }, { label: 'the save after reloading did not go through' });
  assert(mock.getAgentFile('memory:memory').content === `${theirs}\nmine too`, 'a save from the reloaded version lands');
  await page.click(`${view} [data-role="back"]`);
  await pollUntil(page, () => !document.getElementById('memory-list-view')?.hidden, null, { label: 'back did not return to the Memory list' });
  log('409: says it changed elsewhere, keeps the text, Reload shows the current version, the next save lands ✓');

  // 5. a skill's SKILL.md.
  await page.evaluate(() => { document.querySelector('.settings-nav-btn[data-target="skills"]')?.click(); });
  await page.waitForSelector('#skills-groups .skill-row[data-skill="gog"]', { timeout: 8_000 });
  await page.click('#skills-groups .skill-row[data-skill="gog"]');
  await page.waitForSelector('#skills-file-view[data-mode="view"] [data-role="edit"]', { timeout: 8_000 });
  await page.click('#skills-file-view [data-role="edit"]');
  await page.waitForSelector('#skills-file-view[data-mode="edit"] [data-role="editor"]', { timeout: 5_000 });
  assert((await page.inputValue('#skills-file-view [data-role="editor"]')) === GOG_SKILL, 'the editor holds the raw file, frontmatter included');
  const skill2 = `${GOG_SKILL}\n## Calendar\n\nUse \`gog cal list\`.\n`;
  await page.fill('#skills-file-view [data-role="editor"]', skill2);
  await pollUntil(page, mode, { view: '#skills-file-view', mode: 'edit', dirty: 'true' }, { label: 'the skill editor never registered the edit' });
  await shot(page, 'skill-edit');
  await page.click('#skills-file-view [data-role="save"]');
  await pollUntil(page, () => document.querySelector('#skills-file-view')?.dataset.mode === 'view' && !!document.querySelector('#skills-file-view .file-markdown h2')
    && [...document.querySelectorAll('#skills-file-view .file-markdown h2')].some((h) => h.textContent === 'Calendar'), null, { label: 'the saved SKILL.md was not rendered' });
  const last = mock.getAgentFileWrites().at(-1);
  assert(last.key === 'skill:gog' && last.status === 200 && last.body.base_hash === sha(GOG_SKILL) && last.body.content === skill2, `skill save: ${JSON.stringify({ key: last.key, status: last.status })}`);
  log('a SKILL.md saves the same way and re-renders ✓');
}
