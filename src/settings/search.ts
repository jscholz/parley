/**
 * @fileoverview Settings search — a pure client filter over what is already
 * rendered. It reads each row's label and description from the DOM, so
 * agent-published rows are searchable the moment they render and nothing
 * here knows about the settings-extension protocol. Nothing is fetched,
 * stored or re-rendered: rows and groups only gain or lose a class.
 *
 * While a query is active the panel carries `.searching`: CSS shows every
 * section that has a hit, one under the other with its heading (on a phone,
 * unfolded), and hides rows marked `.search-miss` / groups marked
 * `.search-empty`. A section whose own name matches shows whole — that is
 * also how the full-screen sections (Tasks, Usage, …), which have no rows,
 * are found. Rows hidden by Advanced mode stay hidden: search does not
 * change a row's tier.
 */

/** Every whitespace-separated word of `query` occurs in `text` (case-insensitive). */
export function matches(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

function rowText(row: HTMLElement): string {
  const t = row.querySelector<HTMLElement>('.row-text');
  return [(t ?? row).textContent, row.dataset.search].join(' ');
}

const SUBHEAD = '.agent-setting-group-heading, .settings-subhead';
/** What search filters: settings rows, and the status rows of Settings ›
 *  Integrations (one per integration / system check — matched on their
 *  name, kind and meta line, which live in their own .row-text). */
const ROWS = '.row, .status-row';

/** Apply `query` to the panel. Returns the number of sections left showing. */
export function applySearch(panel: HTMLElement, query: string, advancedOn: boolean): number {
  const q = query.trim();
  panel.classList.toggle('searching', q.length > 0);
  const groups = Array.from(panel.querySelectorAll<HTMLElement>('.settings-group[data-section]'));
  let shown = 0;
  for (const group of groups) {
    const rows = Array.from(group.querySelectorAll<HTMLElement>(ROWS));
    const heads = Array.from(group.querySelectorAll<HTMLElement>(SUBHEAD));
    if (!q) {
      group.classList.remove('search-empty');
      for (const el of [...rows, ...heads]) el.classList.remove('search-miss');
      continue;
    }
    const name = group.querySelector<HTMLElement>(':scope > .group-label')?.textContent || '';
    const whole = matches(name, q);
    let hits = 0;
    for (const row of rows) {
      const reachable = advancedOn || !row.closest('[data-advanced]');
      // A sub-list row (push categories) also answers to its heading row's words.
      // Nested controls surface their navigation row in the results.
      if (row.closest('.settings-detail')) continue;
      const detail = row.matches('.settings-link') && document.getElementById(row.getAttribute('aria-controls')!);
      const childHit = detail && Array.from(detail.querySelectorAll<HTMLElement>(ROWS)).some(child =>
        (advancedOn || !child.closest('[data-advanced]')) && matches(rowText(child), q));
      const hit = reachable && (whole || childHit || matches(rowText(row), q));
      row.classList.toggle('search-miss', !hit);
      if (hit) hits += 1;
    }
    // A sub-heading stays only while a row under it does.
    for (const head of heads) {
      let any = false;
      for (let el = head.nextElementSibling as HTMLElement | null; el && !el.matches(SUBHEAD); el = el.nextElementSibling as HTMLElement | null) {
        if (el.matches(ROWS) && !el.classList.contains('search-miss')) { any = true; break; }
      }
      head.classList.toggle('search-miss', !any);
    }
    const reachableGroup = advancedOn || !group.hasAttribute('data-advanced');
    const show = reachableGroup && (hits > 0 || (whole && rows.length === 0));
    group.classList.toggle('search-empty', !show);
    if (show) shown += 1;
  }
  return shown;
}
