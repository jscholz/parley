/**
 * @fileoverview Theme management (dark / light / auto).
 *
 * The theme is one attribute: :root[data-theme]. styles/tokens.generated.css
 * (from design/tokens.json) holds the light and dark token sets keyed on it,
 * and styles/app.css aliases its own variable names to those tokens.
 */

const systemPrefersLight = window.matchMedia('(prefers-color-scheme: light)');

function resolveTheme(mode) {
  if (mode === 'auto') return systemPrefersLight.matches ? 'light' : 'dark';
  return mode;
}

/** @param {string} mode — 'dark' | 'light' | 'auto' */
export function applyTheme(mode) {
  const effective = resolveTheme(mode);
  document.documentElement.dataset.theme = effective;
  const meta = document.getElementById('meta-theme-color');
  // The browser chrome takes the page background of the theme just applied —
  // read from the design token, never a literal that could drift from it.
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--p-bg').trim();
  if (meta && bg) meta.setAttribute('content', bg);
}

/** Call once; re-applies on system preference change if mode is 'auto'. */
export function watchSystem(getMode) {
  systemPrefersLight.addEventListener('change', () => {
    if (getMode() === 'auto') applyTheme('auto');
  });
}
