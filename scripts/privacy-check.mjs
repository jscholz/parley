#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';

// Only allow these addresses in the files that exercise them.
const mockIPs = {
  'proxy/http/public-url.ts': ['10.0.0.0', '172.16.0.0', '192.168.0.0', '100.64.0.0'], // blocked network bases
  'test/proxy-security.test.ts': [
    '10.1.2.3', '172.31.0.1', '192.168.0.1', // private URL rejection
    '100.64.0.0', '100.127.255.255', // carrier network boundaries
    '100.64.0.2', '192.168.1.3', // direct and forwarded callers
  ],
  'proxy/parley/__tests__/artifactBackfill.test.ts': ['100.64.0.7'], // forwarded caller
  'backends/hermes/plugin/tests/test_media_file_delivery.py': ['10.0.0.5'], // mock proxy origin
  'backends/hermes/plugin/tests/test_setup.py': ['10.0.0.5', '10.0.0.9'], // success and refused probes
  'backends/hermes/plugin/parley_setup.py': ['192.168.1.20'], // endpoint placeholder
  'scripts/smoke/mock-backend.mjs': ['192.168.1.20'], // same placeholder
  'proxy/parley/__tests__/setup.test.ts': ['192.168.1.20'], // mock voice server
  'scripts/smoke/settings-follow-voice-service.mjs': ['192.168.1.20'], // mock voice server
  'scripts/smoke/setup-wizard-voice-providers.mjs': ['192.168.1.20'], // mock voice server
  'backends/hermes/plugin/parley_url_guard.py': ['10.0.0.0', '172.16.0.0', '192.168.0.0', '100.64.0.0', '100.100.100.200'], // private bases, a metadata address
  'backends/hermes/plugin/tests/test_integration_backends.py': ['10.1.2.3', '192.168.1.20', '100.64.3.4', '100.100.100.200'], // address policy cases
  'backends/hermes/plugin/tests/test_url_guard.py': ['10.1.2.3', '192.168.1.20', '100.64.3.4', '100.100.100.200', '10.0.0.1'], // address policy table
  'proxy/parley/__tests__/health.test.ts': ['100.64.0.7', '100.64.0.1'], // a tailnet peer / address
  'src/util/safeUrl.test.ts': ['10.0.0.1'], // plain http to a LAN host is refused
};

// Exact synthetic sentinels used to exercise credential handling and redaction.
const testTokens = {
  'audio-bridge/tests/fakes.py': ['test-SECRET-do-not-log-1234567890'],
  'backends/hermes/plugin/tests/test_setup.py': ['or-v1-SECRETSECRETSECRET'],
  'distributions/hermes-box/test/test_embeddings.py': ['proj-SENTINEL0123456789abcdefSECRET'],
  'proxy/parley/__tests__/setup.test.ts': ['or-v1-SECRETSECRETSECRET', 'live-test-0123456789'],
  'scripts/smoke/setup-wizard-live-test.mjs': ['typed-for-openai-0000'],
};

mockIPs['scripts/privacy-check.mjs'] = Object.values(mockIPs).flat(); // the list itself

const rules = [
  ['home path', /(?<![\w.-])\/(?:home|Users)\/(?!user\/|you\/|me\/|mock\/|x\/)[\w.-]+\//gi],
  ['tailnet', /\b(?:[\w-]+\.)+ts\.net\b/gi, m => /(?:^|\.)(example|your-tailnet)\.ts\.net$/i.test(m)],
  ['email', /[\w.+%-]{1,64}@[\w.-]+\.[a-z]{2,}\b/gi, (m, file, line, index) =>
    /@example\.(com|org)$/i.test(m) || /^(?:noreply@(?:anthropic|github)\.com)$/i.test(m)
    || (m === 'git' + '@github.com' && line[index + m.length] === ':') // Git SSH remote
    || (m === '15551234567' + '@s.whatsapp.net' && /test|smoke/.test(file)) // synthetic chat ID
    || (m.endsWith('.example') && /:\/\/[\w-]+:$/.test(line.slice(0, index)))], // URL userinfo fixtures
  ['private IP', /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(?:\.\d{1,3}){2}\b/g,
    (m, file) => mockIPs[file]?.includes(m) || m.split('.').some(n => Number(n) > 255)],
  ['private key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
    (m, file, line, index) => file === 'backends/hermes/plugin/tests/test_native_push.py'
      && line.startsWith(m + '\\nfake\\n-----END PRIVATE KEY-----', index)], // stub PEM
  ['token', /\b(?:sk-[\w-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[\w-]{20,}|github_pat_\w{20,}|xox[baprs]-[\w-]{10,}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]+\.[\w-]+|https:\/\/(?:hooks\.slack\.com\/services|discord\.com\/api\/webhooks)\/[\w/-]{15,})/g,
    (m, file) => m.startsWith('sk-') && testTokens[file]?.includes(m.slice(3))],
];

// Local terms are literals. An optional \b at either end requests a word boundary.
function literal(term) {
  return term.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/^\\\\b|\\\\b$/g, '\\b');
}
const terms = existsSync('.privacy-terms')
  ? readFileSync('.privacy-terms', 'utf8').split('\n').map(t => t.trim()).filter(Boolean) : [];

// Review exceptions apply only to local terms. Remove just the public identifier.
const sageFiles = new Set([
  'audio-bridge/live_voice.py', 'audio-bridge/tests/test_live_test.py', 'docs/LIVE_VOICE.md',
  'proxy/parley/__tests__/setup.test.ts', 'src/setupModel.test.ts',
  'scripts/smoke/mock-backend.mjs', 'scripts/smoke/setup-wizard-live-test.mjs',
]);
// Read the public voice names from the provider choices instead of copying them here.
const provider = 'audio-bridge/live_voice.py';
const choices = terms.length && existsSync(provider) ? readFileSync(provider, 'utf8')
  .match(/"choices": \{"PARLEY_LIVE_VOICE": \[([^\]]+)\]/)?.[1] ?? '' : '';
const voices = [...choices.matchAll(/"id": "(\w+)", "label": "\w+"/g)].map(m => m[1]);
const voice = new RegExp('\\b(?:' + voices.join('|') + ')\\b', 'gi');

function publicMetadata(file, line) {
  if (file === 'LICENSE' && /^Copyright \(c\) \d{4} [\w .-]+$/.test(line)) return '';
  if (file === 'backends/openclaw/package.json') line = line.replace(/@[\w-]+\/parley-openclaw-plugin/, '');
  if (/^mobile\/ios\/(?:README\.md|ParleyNative\.xcodeproj\/project\.pbxproj)$/.test(file)) {
    line = line.replace(/com\.\w+\.parley\.native|(?:DEVELOPMENT_TEAM = |team )[A-Z0-9]{10}/g, '');
  }
  // GitHub owner in public repository URLs, CLI shorthand and release instructions.
  line = line.replace(/(?:github\.com\/|raw\.githubusercontent\.com\/|github:|repository )[\w-]+\/(?:parley|sage-realtime)\b/g, '');
  // Sage voice IDs and labels are part of the external provider contract.
  if (sageFiles.has(file) && /voice|thalia|wss:\/\/typed|"id": "\w+", "label":/i.test(line)) {
    line = line.replace(voice, '');
  }
  return line;
}

const local = terms.length ? new RegExp(terms.map(literal).join('|'), 'gi') : null;
if (local) rules.push(['local term', local]);
const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0');
for (const file of files) {
  if (!file || /(^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|[^/]+\.lock)$/.test(file)) continue;
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
  const bytes = readFileSync(file);
  // One smoke script has literal NULs in JavaScript strings.
  if (!isUtf8(bytes) || (bytes.includes(0) && !file.endsWith('.mjs'))) continue;
  const source = bytes.toString();
  for (const [name, pattern, allowed] of rules) {
    pattern.lastIndex = 0;
    if (!pattern.test(source)) continue;
    pattern.lastIndex = 0;
    const lines = source.split('\n');
    for (const [i, line] of lines.entries()) {
      const input = pattern === local ? publicMetadata(file, line) : line;
      for (const hit of input.matchAll(pattern)) {
        if (allowed?.(hit[0], file, line, hit.index)) continue;
        console.error(file + ':' + (i + 1) + ': ' + name);
        process.exitCode = 1;
      }
    }
  }
}
