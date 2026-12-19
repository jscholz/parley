// Shared selectors and waits for the setup-wizard scenarios. Every wait
// polls; nothing samples the DOM once after an async step.
export const W = '[data-setup-wizard]';
export const CARD = `${W} .setup-card`;

export const wizardOpen = (page, timeout = 8_000) =>
  page.waitForFunction((sel) => { const o = document.querySelector(sel); return !!o && !o.hidden; }, W, { timeout, polling: 100 });

export const wizardClosed = (page, timeout = 8_000) =>
  page.waitForFunction((sel) => { const o = document.querySelector(sel); return !o || o.hidden; }, W, { timeout, polling: 100 });

/** Wait until the card shows `step` (and optionally `view`). */
export const onStep = (page, step, view = null, timeout = 10_000) =>
  page.waitForFunction(([sel, s, v]) => {
    const c = document.querySelector(sel);
    const o = c?.closest('[data-setup-wizard]');
    return !!c && !!o && !o.hidden && c.dataset.step === s && (v === null || (c.dataset.view || '').startsWith(v));
  }, [CARD, step, view], { timeout, polling: 100 });

export const cardText = (page) => page.$eval(CARD, (c) => c.innerText);

/** Record every status line the wizard shows, so a scenario can assert a
 *  transition happened without racing it. */
export async function recordStatus(page) {
  await page.addInitScript(() => {
    window.__setupStatus = [];
    const seen = () => {
      const t = document.querySelector('[data-setup-wizard] .setup-status')?.textContent?.trim();
      if (t && window.__setupStatus[window.__setupStatus.length - 1] !== t) window.__setupStatus.push(t);
    };
    new MutationObserver(seen).observe(document, { childList: true, subtree: true, characterData: true });
  });
}

/** Walk past the optional steps to the summary, whatever this browser's
 *  notification support is. */
export async function skipToDone(page) {
  for (let i = 0; i < 4; i++) {
    const at = await page.waitForFunction((sel) => {
      const c = document.querySelector(sel);
      return c && c.dataset.step !== 'chat' && c.querySelector('.setup-foot button') ? c.dataset.step : null;
    }, CARD, { timeout: 10_000, polling: 100 }).then((h) => h.jsonValue());
    if (at === 'done') return;
    // Skip / Not now / Continue: the first footer button of an optional step.
    await page.click(`${CARD} .setup-foot button:first-child`);
    await page.waitForFunction(([sel, prev]) => document.querySelector(sel)?.dataset.step !== prev, [CARD, at], { timeout: 10_000, polling: 100 });
  }
  throw new Error('setup wizard never reached the summary');
}

/** The voice step's groups as plain data. `kind` says what a card is:
 *  `open` (a button with the chevron), `use-saved` (key saved, one tap),
 *  `unavailable` (a disabled row with the server's note). */
export const voiceGroups = (page) => page.$$eval(`${CARD} .setup-group`, (els) => els.map((g) => ({
  id: g.dataset.group, title: g.querySelector('.setup-group-title')?.textContent,
  usage: g.querySelector('[data-role="usage"]')?.textContent || null,
  rows: [...g.querySelectorAll('.setup-option')].map((o) => ({
    id: o.dataset.option, label: o.querySelector('.setup-option-label')?.textContent,
    kind: o.getAttribute('aria-disabled') === 'true' ? 'unavailable' : o.querySelector('[data-role="use-saved"]') ? 'use-saved' : o.tagName === 'BUTTON' ? 'open' : 'other',
    chevron: !!o.querySelector(':scope > .setup-glyph'), tag: o.querySelector('.setup-option-tag')?.textContent || null,
    state: o.dataset.connected === '1' ? 'connected' : o.dataset.connected === 'pending' ? 'saved' : null,
    caveats: [...o.querySelectorAll('[data-role="caveat"]')].map((x) => x.textContent), text: o.textContent,
  })),
})));

/** Wait until the card for `option` in `group` shows `state` ('1' | 'pending'). */
export const cardState = (page, group, option, state) => page.waitForFunction(([sel, g, o, s]) =>
  document.querySelector(`${sel} .setup-group[data-group="${g}"] .setup-option[data-option="${o}"]`)?.dataset.connected === s,
  [CARD, group, option, state], { timeout: 10_000, polling: 100 });

export const openVoiceCard = async (page, group, option) => {
  await page.click(`${CARD} .setup-group[data-group="${group}"] .setup-option[data-option="${option}"]`);
  await onStep(page, 'speech', 'form');
};
