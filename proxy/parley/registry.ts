import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { dirname } from 'node:path';

// Share the first disk read so concurrent callers never see a half-loaded map.
export function fileRegistry<Entry extends { path: string }>(filename: () => string) {
  let loaded: Promise<Map<string, Entry>> | undefined;
  async function read() {
    const entries = new Map<string, Entry>();
    try {
      const raw = JSON.parse(await fs.readFile(filename(), 'utf8'));
      for (const [id, entry] of Object.entries(raw)) {
        if (/^[a-f0-9]{16}$/.test(id) && typeof (entry as Entry)?.path === 'string')
          entries.set(id, entry as Entry);
      }
    } catch { /* first run / corrupt file → start empty */ }
    return entries;
  }
  function loadRegistry() {
    return loaded ??= read();
  }

  // Serialize snapshots so a slower, older write cannot replace a newer one.
  let pending = Promise.resolve();
  function persistRegistry() {
    const write = pending.then(async () => {
      const file = filename();
      const entries = await loadRegistry();
      await fs.mkdir(dirname(file), { recursive: true });
      const tmp = file + '.tmp-' + randomUUID();
      const handle = await fs.open(tmp, 'wx', 0o600);
      try {
        try { await handle.writeFile(JSON.stringify(Object.fromEntries(entries), null, 2)); }
        finally { await handle.close(); }
        await fs.rename(tmp, file);
      } catch (error) {
        await fs.unlink(tmp).catch(() => {});
        throw error;
      }
    });
    pending = write.catch(() => {});
    return write;
  }

  return { loadRegistry, persistRegistry, reset: () => { loaded = undefined; } };
}
