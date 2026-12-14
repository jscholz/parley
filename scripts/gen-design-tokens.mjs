#!/usr/bin/env node
// design/tokens.json -> the native app's Swift constants and a CSS variables file for the web app.
// Run after editing the tokens: npm run tokens   (node scripts/gen-design-tokens.mjs)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tokens = JSON.parse(fs.readFileSync(path.join(root, 'design/tokens.json'), 'utf8'));
const header = 'Generated from design/tokens.json by scripts/gen-design-tokens.mjs. Do not edit.';

// "#RRGGBB" or "#RRGGBBAA" -> 0xRRGGBBAA
const rgba = (hex) => `0x${(hex.length === 7 ? hex + 'FF' : hex).slice(1).toUpperCase()}`;
const cssColor = (hex) => hex.toLowerCase();

const swift = [
  `// ${header}`,
  'import SwiftUI',
  '',
  'enum Theme {',
  '    enum Colors {',
  ...Object.entries(tokens.color).map(([name, c]) =>
    `        /// ${c.use}\n        static let ${name} = Color(light: ${rgba(c.light)}, dark: ${rgba(c.dark)})`),
  '    }',
  '    enum Fonts {',
  ...Object.entries(tokens.text).filter(([k]) => !k.startsWith('$')).map(([name, t]) =>
    `        /// ${t.px} pt at the default text size\n        static let ${name} = Font.${t.ios}`),
  '    }',
  '    enum Space {',
  ...Object.entries(tokens.space).map(([name, v]) => `        static let ${name}: CGFloat = ${v}`),
  '    }',
  '    enum Radius {',
  ...Object.entries(tokens.radius).map(([name, v]) => `        static let ${name}: CGFloat = ${v}`),
  '    }',
  '}',
  '',
].join('\n');
// The native app lives on its own branch for now. Where its directory is absent, skip that
// output rather than fail, so the one script serves both trees.
// --check writes nothing: it exits 1 when a generated file differs from what the tokens
// would produce now (test/design-tokens.test.ts runs it, so a stale file fails the suite).
const check = process.argv.includes('--check');
const written = [];
const stale = [];
const writeIfDirExists = (rel, text) => {
  const file = path.join(root, rel);
  if (!fs.existsSync(path.dirname(file))) return;
  if (check) {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (current !== text) stale.push(rel);
    return;
  }
  fs.writeFileSync(file, text);
  written.push(path.basename(rel));
};
writeIfDirExists('native/ParleyNative/ParleyNative/Theme.generated.swift', swift);

const kebab = (s) => s.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
const vars = (mode) => [
  ...Object.entries(tokens.color).map(([name, c]) => `  --p-${kebab(name)}: ${cssColor(c[mode])};`),
];
const css = [
  `/* ${header} */`,
  ':root {',
  ...vars('dark'),
  ...Object.entries(tokens.text).filter(([k]) => !k.startsWith('$')).map(([name, t]) => `  --p-text-${name}: ${t.px}px;`),
  ...Object.entries(tokens.space).map(([name, v]) => `  --p-space-${name}: ${v}px;`),
  ...Object.entries(tokens.radius).map(([name, v]) => `  --p-radius-${name}: ${v}px;`),
  '}',
  ':root[data-theme="light"] {',
  ...vars('light'),
  '}',
  '',
].join('\n');
writeIfDirExists('styles/tokens.generated.css', css);
if (check) {
  if (stale.length) {
    console.error(`stale, generated from an older design/tokens.json: ${stale.join(', ')}\nrun: npm run tokens`);
    process.exit(1);
  }
  console.log('generated token files are up to date');
} else {
  console.log(written.length ? `wrote ${written.join(' and ')}` : 'wrote nothing: no output directory exists');
}
