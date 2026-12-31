// Settings › Storage › Backups: a destination's state line (src/backupSettings.ts).
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { destinationLine } from './backupSettings.ts';

const now = Date.parse('2026-12-31T12:00:00Z');
const base = { id: 'abc123def456', kind: 'rclone', label: 'Google Drive (gdrive:parley-box-backup)' };

test('destinationLine: copying, failed with its reason, copied with size, new', () => {
  assert.equal(destinationLine({ ...base, copying: true, ok: true, last_ok_at: '2026-12-31T09:00:00Z' }, now),
    'Copying now… (last copy 3 h ago)');
  assert.equal(destinationLine({ ...base, copying: true }, now), 'Copying now…');
  assert.equal(destinationLine({ ...base, ok: false, last_copy_at: '2026-12-31T11:00:00Z',
    error: 'the remote is full (Drive storage quota exceeded)' }, now),
  'Last copy failed 60 min ago: the remote is full (Drive storage quota exceeded)');
  assert.equal(destinationLine({ ...base, ok: true, last_ok_at: '2026-12-31T11:59:30Z', bytes: 10_660_000_000 }, now),
    'Copied just now · 9.93 GB');
  assert.equal(destinationLine({ ...base, ok: null }, now), 'Added — the first copy runs with the next backup');
});
