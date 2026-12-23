import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function discoverScenarios(directory = path.join(import.meta.dirname, 'smoke')) {
  const scenarios = [];
  for (const file of readdirSync(directory).sort()) {
    if (!file.endsWith('.mjs') || file === 'lib.mjs') continue;
    const location = path.join(directory, file);
    const mod = await import(pathToFileURL(location).href);
    if (typeof mod.default !== 'function') continue;
    scenarios.push({
      file, path: location,
      name: mod.NAME || file.slice(0, -4),
      description: mod.DESCRIPTION || '',
      status: mod.STATUS || 'unknown',
      backend: mod.BACKEND || 'either',
      mockSetup: mod.MOCK_SETUP || null,
      run: mod.default,
      module: mod,
    });
  }
  return scenarios;
}

export function selectScenarios(scenarios, argv, isolated) {
  const filters = argv.filter(a => !a.startsWith('--'));
  const exact = argv.includes('--exact-names');
  const mockedOnly = argv.includes('--mocked-only');
  const skippedReal = [];
  const runnable = scenarios.filter(s => {
    // Only a full name overrides status. Shard assignments must never
    // expand a second time into other names containing this one.
    if (s.status !== 'implemented'
      && !(s.status === 'stub' && argv.includes('--include-stubs'))
      && !(s.status === 'install-only' && argv.includes('--include-install'))
      && !filters.includes(s.name)) return false;
    if (filters.length && !filters.some(f => exact ? s.name === f : s.name.includes(f))) return false;
    if (s.backend === 'real' && (isolated || mockedOnly)) {
      if (!mockedOnly) skippedReal.push(s.name);
      return false;
    }
    return true;
  });
  return { runnable, skippedReal };
}

// Longest-first greedy bin packing on known durations (unknown = 10 s).
export function shardNames(scenarios, shards, durations) {
  const names = scenarios.map(s => s.name);
  const bins = Array.from({ length: Math.min(shards, names.length) }, () => ({ total: 0, names: [] }));
  for (const n of names.sort((a, b) => (durations[b] ?? 10000) - (durations[a] ?? 10000))) {
    const bin = bins.reduce((m, b) => (b.total < m.total ? b : m));
    bin.names.push(n);
    bin.total += durations[n] ?? 10000;
  }
  return bins.map(b => b.names).filter(names => names.length);
}
