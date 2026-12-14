// Settings › Advanced mode (2026-10-26: "the settings menu is pretty
// overwhelming. lets add a toggle in the bottom left for 'advanced mode'
// which exposes everything, but by default it hides most of the crazy
// stuff eg all the hindsight memory settings"). Basic mode hides Parley
// rows marked data-advanced and agent rows the agent flags
// `advanced: true`, with a "N more in Advanced mode" hint; a section left
// with nothing basic hides itself and its nav entry (Hotkeys, Meetings,
// Voice output, Voice phrases), as do the sections marked advanced as a
// whole (Tasks, Usage, Skills, Memory files). The toggle shows everything
// and is remembered across reloads.
//
// Basic = what the native app shows up front (2026-12-14): push on/off,
// text size + theme, model + runtime profile, integration/system status,
// storage, microphone + dictation vocabulary. The tier is decided by each
// row's own flag — an agent row published WITHOUT `advanced` into an
// otherwise-advanced section (here: "Voice phrases") brings that section
// back in basic mode.

import { waitForReady, openSettingsPanel, assert } from './lib.mjs';

export const NAME = 'settings-advanced-mode';
export const DESCRIPTION = 'Settings hides advanced sections/rows (incl. agent rows flagged advanced) until the bottom-left Advanced mode toggle is on; the choice persists';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.setSettingsSchema([
    { id: 'model', label: 'Model', category: 'Agent', type: 'enum', value: 'a', options: [{ value: 'a', label: 'A' }] },
    { id: 'memory_enabled', label: 'Hindsight memory', category: 'Agent', group: 'Memory · Hindsight', type: 'toggle', value: true, advanced: true },
    { id: 'memory_bank', label: 'Memory bank', category: 'Agent', group: 'Memory · Hindsight', type: 'text', value: 'main', advanced: true },
    { id: 'runtime_profile', label: 'Runtime profile', category: 'Agent', group: 'Where models run', type: 'enum', value: 'cloud', options: [{ value: 'cloud', label: 'Cloud' }, { value: 'local', label: 'Local' }] },
  ]);
}
const FORK_ROW = { id: 'fork_phrase', label: 'Wake phrase', category: 'Voice phrases', type: 'text', value: 'hey' };
function withForkRow(mock) {
  mock.setSettingsSchema([
    { id: 'model', label: 'Model', category: 'Agent', type: 'enum', value: 'a', options: [{ value: 'a', label: 'A' }] },
    FORK_ROW,
  ]);
}

const probe = (page) => page.evaluate(() => {
  const vis = (el) => !!el && getComputedStyle(el).display !== 'none';
  const navVisible = (t) => vis(document.querySelector(`.settings-nav-btn[data-target="${t}"]`));
  const rowVisible = (id) => vis(document.querySelector(`#settings [data-agent-setting="${id}"]`) || document.getElementById(id)?.closest('.row'));
  return {
    advanced: document.body.classList.contains('settings-advanced'),
    navHotkeys: navVisible('interaction'), navTasks: navVisible('tasks'), navUsage: navVisible('usage'), navSkills: navVisible('skills'), navMemoryFiles: navVisible('memory-files'),
    navSep: vis(document.querySelector('#settings .settings-nav-sep')),
    memoryFilesLabel: document.querySelector('.settings-nav-btn[data-target="memory-files"]')?.textContent, navStorage: navVisible('storage'), navAgent: navVisible('agent'),
    gutterRow: vis(document.getElementById('set-gutter')?.closest('.row')),
    fontRow: vis(document.getElementById('set-fontsize')?.closest('.row')),
    model: rowVisible('model'), memory: rowVisible('memory_enabled'), runtime: rowVisible('runtime_profile'),
    navMeetings: navVisible('meetings'), navVoice: navVisible('voice'), navIntegrations: navVisible('integrations'), navNotifications: navVisible('notifications'),
    groupVoiceOutput: vis(document.querySelector('.settings-group[data-section="voice-output"]')),
    groupVoicePhrases: vis(document.querySelector('.settings-group[data-section="voice-phrases"]')),
    push: rowVisible('set-push'), quiet: rowVisible('set-quiet-hours-enabled'), markRead: rowVisible('set-mark-all-read'), testPush: rowVisible('set-push-test'), chime: rowVisible('set-audio-feedback'),
    theme: rowVisible('set-theme'), mic: rowVisible('set-mic'), keyterms: rowVisible('set-stt-keyterms'), sendword: rowVisible('set-listen-stt'),
    sendWord: rowVisible('set-commit-phrase'), forkRow: rowVisible('fork_phrase'),
    addIntegration: vis(document.querySelector('[data-role="int-add"]')), integrationsHost: vis(document.getElementById('integrations-host')),
    hotkeyRow: rowVisible('set-hotkey-call'), wakeRow: rowVisible('set-wake'),
    memHeading: vis(document.querySelector('.agent-setting-group-heading[data-agent-setting-group="Memory · Hindsight"]')),
    hintDisplay: (() => { const h = document.querySelector('.settings-group[data-section="display"] .settings-advanced-hint'); return h && !h.hidden ? h.textContent : ''; })(),
    hintAgent: (() => { const h = document.querySelector('.settings-group[data-section="agent"] .settings-advanced-hint'); return h && !h.hidden ? h.textContent : ''; })(),
    toggleChecked: document.getElementById('settings-advanced-toggle')?.checked,
  };
});

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSettingsPanel(page);
  await page.waitForFunction(() => document.getElementById('settings')?.classList.contains('on'), null, { timeout: 4000 });
  await page.waitForFunction(() => document.querySelector('#settings [data-agent-setting="memory_enabled"], #settings [data-agent-setting="model"]'), null, { timeout: 5000 }).catch(() => {});
  await page.click('.settings-nav-btn[data-target="display"]');
  const basic = await probe(page);
  assert(!basic.advanced && basic.toggleChecked === false, `basic mode by default: ${JSON.stringify(basic)}`);
  assert(!basic.navHotkeys && !basic.navMeetings, `sections with nothing basic are hidden from the nav: ${JSON.stringify(basic)}`);
  assert(basic.navNotifications && basic.navAgent && basic.navIntegrations && basic.navStorage && basic.navVoice, `Notifications, Display, Agent, Integrations, Storage and Voice stay: ${JSON.stringify(basic)}`);
  assert(!basic.navTasks && !basic.navUsage && !basic.navSkills && !basic.navMemoryFiles && !basic.navSep, `Tasks / Usage / Skills / Memory files and their separator are hidden in basic mode: ${JSON.stringify(basic)}`);
  assert(basic.memoryFilesLabel === 'Memory files', `the memory section is labelled "Memory files": ${JSON.stringify(basic.memoryFilesLabel)}`);
  assert(basic.fontRow && !basic.gutterRow, `Display: text size stays, transcript margin hidden: ${JSON.stringify(basic)}`);
  // Transcript margin, Reading width (2026-11-04), Spell check in composer
  // (2026-11-17), Developer mode.
  assert(/4 more in Advanced mode/.test(basic.hintDisplay), `Display section hints at hidden rows (got ${JSON.stringify(basic.hintDisplay)})`);
  assert(basic.theme, 'Display: theme stays');
  log('basic: sections + rows hidden, hint shown ✓');

  await page.click('.settings-nav-btn[data-target="notifications"]');
  const notif = await probe(page);
  assert(notif.push && !notif.quiet && !notif.markRead && !notif.testPush && !notif.chime, `Notifications: only the push switch is basic: ${JSON.stringify(notif)}`);
  await page.click('.settings-nav-btn[data-target="voice"]');
  const voice = await probe(page);
  assert(voice.mic && voice.keyterms && !voice.sendword, `Voice: microphone + dictation vocabulary are basic, the sendword detector is not: ${JSON.stringify(voice)}`);
  assert(!voice.groupVoiceOutput && !voice.groupVoicePhrases && !voice.sendWord, `Voice output / Voice phrases have nothing basic and hide: ${JSON.stringify(voice)}`);
  await page.click('.settings-nav-btn[data-target="integrations"]');
  const integ = await probe(page);
  assert(integ.integrationsHost && !integ.addIntegration, `Integrations: status stays, "Add integration" is advanced: ${JSON.stringify(integ)}`);
  log('basic: Notifications / Voice / Integrations show the native app\'s up-front set ✓');

  await page.click('.settings-nav-btn[data-target="agent"]');
  const agent = await probe(page);
  assert(agent.model && agent.runtime && !agent.memory && !agent.memHeading, `Agent: model + runtime profile visible, hindsight rows + heading hidden: ${JSON.stringify(agent)}`);
  assert(/2 more in Advanced mode/.test(agent.hintAgent), `Agent section hint (got ${JSON.stringify(agent.hintAgent)})`);
  log('basic: agent-flagged rows hidden with their heading ✓');

  await page.click('#settings-advanced-toggle');
  const adv = await probe(page);
  assert(adv.advanced && adv.navHotkeys && adv.navTasks && adv.navUsage && adv.navSkills && adv.navMemoryFiles && adv.navSep && adv.navStorage, `advanced mode shows every section: ${JSON.stringify(adv)}`);
  assert(adv.memory && adv.memHeading && adv.hintAgent === '', `agent rows + heading back, hint gone: ${JSON.stringify(adv)}`);
  assert(adv.navMeetings, `Meetings is back: ${JSON.stringify(adv)}`);
  await page.click('.settings-nav-btn[data-target="voice"]');
  const advVoice = await probe(page);
  assert(advVoice.groupVoiceOutput && advVoice.groupVoicePhrases && advVoice.sendWord && advVoice.sendword, `Voice: every group and row is back: ${JSON.stringify(advVoice)}`);
  await page.click('.settings-nav-btn[data-target="interaction"]');
  const advKeys = await probe(page);
  assert(advKeys.hotkeyRow && advKeys.wakeRow, `Hotkeys: rows visible on desktop with Advanced on: ${JSON.stringify(advKeys)}`);
  await page.click('.settings-nav-btn[data-target="display"]');
  const advDisplay = await probe(page);
  assert(advDisplay.gutterRow, 'Display: transcript margin visible in advanced mode');
  log('advanced: everything visible ✓');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForReady(page);
  await openSettingsPanel(page);
  await page.waitForFunction(() => document.getElementById('settings')?.classList.contains('on'), null, { timeout: 4000 });
  const after = await probe(page);
  assert(after.advanced && after.toggleChecked === true && after.navHotkeys, `advanced mode persists across reload: ${JSON.stringify(after)}`);
  log('persists across reload ✓');

  // The extension protocol decides the tier, not a list in the client: a
  // fork's agent publishes one row WITHOUT `advanced` into "Voice phrases"
  // (every built-in row there is advanced) and the section is back in basic.
  withForkRow(mock);
  await page.evaluate(() => { localStorage.setItem('parley.settings.advanced', '0'); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForReady(page);
  await openSettingsPanel(page);
  await page.waitForFunction(() => document.getElementById('settings')?.classList.contains('on'), null, { timeout: 4000 });
  await page.waitForSelector('#settings [data-agent-setting="fork_phrase"]', { state: 'attached', timeout: 5000 });
  await page.click('.settings-nav-btn[data-target="voice"]');
  const fork = await probe(page);
  assert(!fork.advanced && fork.groupVoicePhrases && fork.forkRow && !fork.sendWord, `an agent row without the advanced flag brings its section back in basic mode, built-in advanced rows stay hidden: ${JSON.stringify(fork)}`);
  log('tier follows the row flag for agent-published rows ✓');
}
