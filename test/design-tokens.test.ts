// The web app and the native app take their look from one file,
// design/tokens.json. These tests keep the web half honest: the generated
// stylesheet is current, the page loads it before the app stylesheet, the
// theme layer of app.css holds no colour of its own, and the few places
// that cannot read a CSS variable (static HTML, the manifest, a fallback)
// carry the token's value rather than a private one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');
const tokens = JSON.parse(read('design/tokens.json'));
const kebab = (s: string) => s.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
const LITERAL_COLOUR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|hsl)a?\(/;

test('generated token files are current with design/tokens.json', () => {
  let out = '';
  let code = 0;
  try {
    out = execFileSync(process.execPath, ['scripts/gen-design-tokens.mjs', '--check'], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' });
  } catch (e: any) {
    code = e.status ?? 1;
    out = `${e.stdout || ''}${e.stderr || ''}`;
  }
  assert.equal(code, 0, `styles/tokens.generated.css is stale — run \`npm run tokens\` and commit the result.\n${out}`);
});

test('every colour token has a light and a dark value, and reaches the stylesheet in both', () => {
  const css = read('styles/tokens.generated.css');
  const [darkBlock, lightBlock] = css.split(':root[data-theme="light"]');
  assert.ok(lightBlock, 'generated css has a light block');
  for (const [name, c] of Object.entries<any>(tokens.color)) {
    assert.match(c.dark, /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/, `${name}.dark`);
    assert.match(c.light, /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/, `${name}.light`);
    assert.ok(c.use, `${name} says what it is for`);
    assert.ok(darkBlock.includes(`--p-${kebab(name)}: ${c.dark.toLowerCase()};`), `dark --p-${kebab(name)}`);
    assert.ok(lightBlock.includes(`--p-${kebab(name)}: ${c.light.toLowerCase()};`), `light --p-${kebab(name)}`);
  }
});

test('the page loads the tokens before the app stylesheet, and the service worker precaches them', () => {
  const html = read('index.html');
  const t = html.indexOf('href="/styles/tokens.generated.css"');
  const a = html.indexOf('href="/styles/app.css"');
  assert.ok(t > 0, 'index.html links styles/tokens.generated.css');
  assert.ok(t < a, 'tokens stylesheet comes before app.css');
  assert.ok(read('sw.js').includes("'/styles/tokens.generated.css'"), 'sw.js APP_SHELL lists the tokens stylesheet');
});

test('the theme layer of app.css is aliases only — no literal colour', () => {
  const css = read('styles/app.css');
  const start = css.indexOf(':root {');
  const end = css.indexOf('/* Scrollbars');
  assert.ok(start >= 0 && end > start, 'theme layer found at the top of app.css');
  const layer = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
  const offenders = layer.split('\n').filter((l) => LITERAL_COLOUR.test(l)).map((l) => l.trim());
  assert.deepEqual(offenders, [], 'add a token to design/tokens.json instead of a literal colour in the theme layer');
  // No second definition of a themed name further down (a per-theme override
  // there would silently win over the tokens).
  assert.equal((css.match(/^\s*--(bg|surface|surface-2|fg|muted|primary|danger|border|border-strong|approval)\s*:/gm) || []).length, 10,
    'each themed alias is defined exactly once');
  for (const name of ['bg', 'surface', 'surface-raised', 'user-bubble', 'text', 'text-secondary', 'separator', 'accent', 'on-accent', 'danger']) {
    assert.ok(layer.includes(`var(--p-${name})`), `theme layer uses --p-${name}`);
  }
});

test('every --p-* variable app.css uses exists in the generated file', () => {
  const generated = read('styles/tokens.generated.css');
  const used = new Set([...read('styles/app.css').matchAll(/var\((--p-[a-z0-9-]+)/g)].map((m) => m[1]));
  for (const v of used) assert.ok(generated.includes(`${v}:`), `${v} is not a generated token`);
});

test('places that cannot read a CSS variable carry the dark background token', () => {
  const bg = tokens.color.bg.dark.toLowerCase();
  assert.ok(read('index.html').includes(`<meta name="theme-color" content="${bg}"`), 'index.html theme-color');
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.background_color.toLowerCase(), bg, 'manifest background_color');
  assert.equal(manifest.theme_color.toLowerCase(), bg, 'manifest theme_color');
});

test('the CAP host picker loads the tokens and its fallbacks equal the dark tokens', () => {
  const html = read('mobile/webdir/index.html');
  assert.ok(html.includes('href="styles/tokens.generated.css"'), 'host picker links the tokens stylesheet');
  const fallbacks = [...html.matchAll(/var\(--p-([a-z-]+),\s*(#[0-9a-fA-F]{6,8})\)/g)];
  assert.ok(fallbacks.length >= 6, 'host picker aliases found');
  const byKebab = Object.fromEntries(Object.entries<any>(tokens.color).map(([n, c]) => [kebab(n), c.dark.toLowerCase()]));
  for (const [, name, hex] of fallbacks) assert.equal(hex.toLowerCase(), byKebab[name], `fallback for --p-${name}`);
});
