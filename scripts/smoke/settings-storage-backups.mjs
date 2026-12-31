// Settings › Storage › Backups (the Parley box; src/backupSettings.ts).
// Mocked /api/parley/backup*: a tiny state machine plays the box's backup tool.
//
//   1  first run: "Save your recovery key"; the key only appears after a POST
//      that carries the explicit header; "I saved it" gates Done; Done records it
//   2  until a destination exists the block says plainly that backups are on this
//      machine only; Back up now → running → done (polled, not sampled)
//   3  failing: no success for 30 h is a red headline with the reason
//   4  destinations: forms come from the server's kinds (secret fields are
//      password inputs); a rejected check shows the server's sentence in the
//      form; a good one lists the destination; Remove confirms and DELETEs;
//      the folder kind, unmounted, says how to mount one; the rclone kind (Google
//      Drive) keeps its capitalised name and its pasted sign-in is a text area that
//      leaves the page once sent; its row shows copying / size / a failed copy's reason
//   5  Download backup asks the download route (no key in the URL)
//   6  a server without backups (404) shows no block at all
import { waitForReady, assert, openSettingsSection, pollUntil } from './lib.mjs';

export const NAME = 'settings-storage-backups';
export const DESCRIPTION = 'Settings › Storage › Backups: recovery key reveal + confirm, local-only notice, Back up now, failing state, S3/folder destinations, download';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const KEY = 'K7Q2M-9XW4T-PL3RH-Z8N6V-C5JD2-B1FGY';
const H = 3_600_000;

export function backupState(over = {}) {
  const now = Date.now();
  return {
    available: true, enabled: true,
    schedule: { time: '03:30', tz: 'UTC', next_at: new Date(now + 10 * H).toISOString() },
    retention: { daily: 7, weekly: 4, monthly: 6 },
    running: null,
    last_run: { started_at: new Date(now - 3 * H).toISOString(), finished_at: new Date(now - 3 * H + 40_000).toISOString(), ok: true, error: null, reason: 'nightly', warnings: [] },
    last_success_at: new Date(now - 3 * H).toISOString(),
    stale_after_hours: 26,
    repo: { bytes: 734_003_200, snapshots: 9, latest_at: new Date(now - 3 * H).toISOString() },
    local_only: true,
    recovery_key: { exists: true, created_at: new Date(now - 5 * 86_400_000).toISOString(), acknowledged: true },
    destinations: [],
    destination_kinds: [
      { kind: 'folder', label: 'A folder on this computer', description: 'A folder on the machine running the box, mounted into it.', available: false, mounted: false,
        unavailable_reason: 'no folder is mounted at /backup-folder (see distributions/hermes-box/README.md, Backups)', path: '/backup-folder', fields: [] },
      { kind: 's3', label: 'S3-compatible storage', description: 'Amazon S3, Backblaze B2, Cloudflare R2, Wasabi, MinIO … — anything that speaks S3.', available: true,
        fields: [
          { id: 'endpoint', label: 'Endpoint', placeholder: 'https://s3.us-east-1.amazonaws.com', required: true },
          { id: 'bucket', label: 'Bucket', placeholder: 'my-parley-backups', required: true },
          { id: 'prefix', label: 'Folder in the bucket', placeholder: 'parley-box-backup', required: false },
          { id: 'region', label: 'Region', placeholder: 'optional, e.g. us-east-1', required: false },
          { id: 'access_key_id', label: 'Access key', secret: true, required: true },
          { id: 'secret_access_key', label: 'Secret key', secret: true, required: true },
        ] },
      { kind: 'rclone', label: 'Google Drive or another rclone remote', description: 'Paste what rclone authorize printed.', available: true,
        config_path: '/opt/data/box-backup/rclone/rclone.conf',
        fields: [
          { id: 'config', label: 'Sign-in: what `rclone authorize` printed (or an rclone config section)', secret: true, multiline: true, required: false },
          { id: 'remote', label: 'Remote name', placeholder: 'gdrive', required: false },
          { id: 'path', label: 'Folder on the remote', placeholder: 'parley-box-backup', required: false },
        ] },
    ],
    health: { worst: 'OK', lines: [{ level: 'OK', id: 'last-backup', text: 'last backup 3 h ago' }] },
    ...over,
  };
}

const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

export default async function run({ page, log }) {
  const s = { st: backupState({ recovery_key: { exists: true, acknowledged: false }, last_success_at: null, last_run: null, repo: {},
    health: { worst: 'WARN', lines: [{ level: 'OK', id: 'last-backup', text: 'no backup yet' }, { level: 'WARN', id: 'recovery-key', text: 'not saved' }] } }),
  reveals: [], saved: 0, runs: 0, adds: [], deletes: [], downloads: 0, tickets: [], downloadUrls: [], pollsWhileRunning: 0 };
  await page.route('**/api/parley/backup', (route) => {
    if (s.st.running && ++s.pollsWhileRunning >= 2) {
      s.st = backupState({ recovery_key: { exists: true, acknowledged: true } });
    }
    json(route, 200, s.st);
  });
  await page.route('**/api/parley/backup/recovery-key', (route) => {
    s.reveals.push(route.request().headers()['x-parley-intent'] || null);
    if (route.request().headers()['x-parley-intent'] !== 'show-recovery-key') return json(route, 400, { error: 'confirm_required' });
    json(route, 200, { key: KEY });
  });
  await page.route('**/api/parley/backup/recovery-key/saved', (route) => {
    s.saved += 1; s.st.recovery_key = { ...s.st.recovery_key, acknowledged: true };
    s.st.health = { worst: 'OK', lines: [{ level: 'OK', id: 'last-backup', text: 'no backup yet' }] };
    json(route, 200, { ok: true, acknowledged: true });
  });
  await page.route('**/api/parley/backup/run', (route) => {
    s.runs += 1; s.st = { ...s.st, running: { phase: 'copying chat databases', started_at: new Date().toISOString() } };
    s.pollsWhileRunning = 0;
    json(route, 202, { ok: true, started: true });
  });
  await page.route('**/api/parley/backup/destinations', (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    s.adds.push(body);
    if (body.bucket === 'no-such-bucket') return json(route, 400, { error: 'backup_error', message: 'the bucket does not exist (create it first)' });
    s.st.destinations = body.kind === 'rclone'
      ? [{ id: 'e1f2a3b4c5d6', kind: 'rclone', label: 'Google Drive (gdrive:parley-box-backup)', added_at: new Date().toISOString(), ok: null }]
      : [{ id: 'd0e1f2a3b4c5', kind: 's3', label: `${body.bucket} on ${body.endpoint.replace(/^https?:\/\//, '')}`, added_at: new Date().toISOString(), ok: null }];
    s.st.local_only = false;
    json(route, 200, { ok: true, note: 'ready; the first copy starts now' });
  });
  await page.route('**/api/parley/backup/destinations/*', (route) => {
    s.deletes.push(route.request().url().split('/').pop()); s.st.destinations = []; s.st.local_only = true;
    json(route, 200, { ok: true });
  });
  await page.route('**/api/parley/backup/download-ticket', (route) => {
    s.tickets.push(route.request().headers()['x-parley-intent'] || '');
    json(route, 200, { ticket: 'T1cket', url: '/api/parley/backup/download?ticket=T1cket', expires_in_s: 60 });
  });
  await page.route(/\/api\/parley\/backup\/download\?ticket=/, (route) => {
    s.downloads += 1;
    s.downloadUrls.push(route.request().url());
    route.fulfill({ status: 200, headers: { 'content-type': 'application/x-tar', 'content-disposition': 'attachment; filename="parley-backup-2026-12-20.tar"' }, body: 'tar' });
  });

  await waitForReady(page);
  await openSettingsSection(page, 'storage');
  const B = '#backup-host';
  await page.waitForFunction((b) => document.querySelector(`${b} [data-role="key-callout"]`), B, { timeout: 8_000, polling: 100 });

  // ── 1 ────────────────────────────────────────────────────────────────
  assert(!(await page.content()).includes(KEY), 'the key is not on the page before it is asked for');
  await page.click(`${B} [data-role="key-callout"] [data-role="show-key"]`);
  await page.waitForFunction((b) => document.querySelector(`${b} [data-role="recovery-key"]`)?.textContent, B, { timeout: 5_000, polling: 100 });
  assert(await page.$eval(`${B} [data-role="recovery-key"]`, (e) => e.textContent) === KEY, 'the key is shown');
  assert(s.reveals.length === 1 && s.reveals[0] === 'show-recovery-key', `reveal carried the explicit header: ${JSON.stringify(s.reveals)}`);
  await assertKeyDownload(page, B, KEY, s.reveals);
  log('Download saves the key as a text file ✓');
  assert(await page.$eval(`${B} [data-role="key-saved"]`, (b) => b.disabled), 'Done waits for "I saved it"');
  await page.check(`${B} [data-role="key-saved-check"]`);
  await page.click(`${B} [data-role="key-saved"]`);
  await page.waitForFunction((b) => !document.querySelector(`${b} [data-role="recovery-key"]`) && !document.querySelector(`${b} [data-role="key-callout"]`), B, { timeout: 5_000, polling: 100 });
  assert(s.saved === 1, 'Done recorded the key as saved');
  assert(!(await page.content()).includes(KEY), 'the key leaves the page once saved');
  log('recovery key: explicit reveal, "I saved it" gate, gone afterwards ✓');

  // ── 2 ────────────────────────────────────────────────────────────────
  assert(/machine only/.test(await page.$eval(`${B} [data-role="local-only"]`, (e) => e.textContent)), 'says plainly where the backups are');
  assert(await page.$eval(`${B} [data-role="download"]`, (b) => b.disabled), 'no download before a backup exists');
  await page.click(`${B} [data-role="run"]`);
  await pollUntil(page, (b) => document.querySelector(`${b} [data-role="backup-title"]`)?.textContent === 'Backing up…', B, { timeout: 6_000 });
  await pollUntil(page, (b) => /^Last backup /.test(document.querySelector(`${b} [data-role="backup-title"]`)?.textContent || ''), B, { timeout: 12_000 });
  assert(s.runs === 1, 'Back up now POSTed once');
  assert(/700\.0 MB · 9 snapshots/.test(await page.$eval(`${B} .backup-status`, (e) => e.textContent)), 'size and snapshot count shown');
  log('local-only notice; Back up now → running → done ✓');

  // ── 5 ────────────────────────────────────────────────────────────────
  const dlEvent = page.waitForEvent('download', { timeout: 5_000 }).catch(() => null);
  await page.click(`${B} [data-role="download"]`);
  for (let t = Date.now(); s.downloads < 1 && Date.now() - t < 5_000;) await new Promise((r) => setTimeout(r, 100));
  const dl = await dlEvent;
  assert(s.tickets.length === 1 && s.tickets[0] === 'download-backup', `a ticket was asked for with the intent header: ${JSON.stringify(s.tickets)}`);
  assert(s.downloads === 1 || /\/api\/parley\/backup\/download\?ticket=T1cket$/.test(dl?.url() || ''), `Download backup used the ticket (${s.downloads}, ${dl?.url()}, ${s.downloadUrls})`);
  assert(!/K7Q2M|very-secret/.test(dl?.suggestedFilename() || ''), 'nothing secret in the file name');
  log('Download backup → ticket (intent header) → /api/parley/backup/download?ticket= ✓');

  // ── 4 ────────────────────────────────────────────────────────────────
  const folder = await page.$eval(`${B} .backup-add[data-kind="folder"]`, (e) => ({ disabled: e.querySelector('button').disabled, text: e.textContent }));
  assert(folder.disabled && /compose\.yaml/.test(folder.text) && /None is mounted at \/backup-folder/.test(folder.text), `unmounted folder: disabled with the how-to: ${folder.text}`);
  await page.click(`${B} .backup-add[data-kind="s3"] button`);
  await page.waitForSelector(`${B} .backup-form[data-kind="s3"]`, { timeout: 3_000 });
  const types = await page.$$eval(`${B} .backup-form input`, (i) => i.map((x) => `${x.dataset.field}:${x.type}`));
  assert(types.join() === 'endpoint:text,bucket:text,prefix:text,region:text,access_key_id:password,secret_access_key:password', `fields from the kind: ${types}`);
  const fill = async (bucket) => {
    await page.fill(`${B} input[data-field="endpoint"]`, 'https://s3.eu-central-003.backblazeb2.com');
    await page.fill(`${B} input[data-field="bucket"]`, bucket);
    await page.fill(`${B} input[data-field="access_key_id"]`, 'AKIA-TEST');
    await page.fill(`${B} input[data-field="secret_access_key"]`, 'very-secret-value');
    await page.click(`${B} [data-role="save-destination"]`);
  };
  await fill('no-such-bucket');
  await page.waitForFunction((b) => /bucket does not exist/.test(document.querySelector(`${b} [data-role="form-error"]`)?.textContent || ''), B, { timeout: 5_000, polling: 100 });
  log('a rejected check shows the server\'s reason in the form ✓');
  await page.fill(`${B} input[data-field="bucket"]`, 'parley-backups');
  await page.click(`${B} [data-role="save-destination"]`);
  await page.waitForFunction((b) => document.querySelector(`${b} .backup-dest[data-destination]`), B, { timeout: 5_000, polling: 100 });
  const sent = s.adds[s.adds.length - 1];
  assert(sent.kind === 's3' && sent.secret_access_key === 'very-secret-value' && sent.bucket === 'parley-backups', `add body: ${JSON.stringify({ ...sent, secret_access_key: '…' })}`);
  assert(!(await page.content()).includes('very-secret-value'), 'the secret is gone from the page');
  assert(!(await page.$(`${B} [data-role="local-only"]`)), 'no "machine only" notice once a destination exists');
  assert(/parley-backups on s3\.eu-central-003\.backblazeb2\.com/.test(await page.$eval(`${B} .backup-dest`, (e) => e.textContent)), 'the destination is listed');
  await page.click(`${B} [data-role="remove-destination"]`);
  await page.waitForSelector('.sk-confirm .sk-confirm-accept', { timeout: 3_000 });
  await page.click('.sk-confirm .sk-confirm-accept');
  await page.waitForFunction((b) => !document.querySelector(`${b} .backup-dest[data-destination]`), B, { timeout: 5_000, polling: 100 });
  assert(s.deletes.join() === 'd0e1f2a3b4c5', `Remove DELETEd the destination: ${JSON.stringify(s.deletes)}`);
  log('S3 destination: fields from the server, add, list, remove ✓');

  const addDrive = await page.$eval(`${B} .backup-add[data-kind="rclone"] button`, (b) => b.textContent);
  assert(addDrive === 'Add Google Drive or another rclone remote', `the name keeps its capitals: ${addDrive}`);
  await page.click(`${B} .backup-add[data-kind="rclone"] button`);
  await page.waitForSelector(`${B} .backup-form[data-kind="rclone"] textarea[data-field="config"]`, { timeout: 3_000 });
  const paste = 'Paste the following into your remote machine --->\n{"access_token":"ya29.smoke","refresh_token":"1//smoke-refresh"}\n<---End paste';
  await page.fill(`${B} textarea[data-field="config"]`, paste);
  await page.click(`${B} [data-role="save-destination"]`);
  await page.waitForFunction((b) => document.querySelector(`${b} .backup-dest[data-destination="e1f2a3b4c5d6"]`), B, { timeout: 5_000, polling: 100 });
  const sentDrive = s.adds[s.adds.length - 1];
  assert(sentDrive.kind === 'rclone' && sentDrive.config === paste, 'the pasted block was sent intact');
  assert(!(await page.content()).includes('smoke-refresh'), 'the sign-in is gone from the page');
  s.st.destinations = [{ id: 'e1f2a3b4c5d6', kind: 'rclone', label: 'Google Drive (gdrive:parley-box-backup)', ok: false,
    last_copy_at: new Date(Date.now() - 2 * H).toISOString(), error: 'the remote did not accept the saved sign-in (expired or revoked) — connect it again' }];
  await waitForReady(page);
  await openSettingsSection(page, 'storage');
  await pollUntil(page, (b) => /did not accept the saved sign-in/.test(document.querySelector(`${b} .backup-dest [data-role="destination-state"]`)?.textContent || ''), B, { timeout: 8_000 });
  s.st.destinations = [];
  s.st.local_only = true;
  log('Google Drive (rclone): capitalised add, text-area sign-in sent once, failed copy shows its reason ✓');

  // ── 3 ────────────────────────────────────────────────────────────────
  s.st = backupState({
    last_success_at: new Date(Date.now() - 30 * H).toISOString(),
    last_run: { ok: false, error: 'restic backup failed: Fatal: unable to save snapshot: disk full', finished_at: new Date(Date.now() - 2 * H).toISOString() },
    health: { worst: 'FAIL', lines: [{ level: 'FAIL', id: 'last-backup', text: 'no successful backup for 30 h (last 30 h ago)' },
      { level: 'FAIL', id: 'last-run', text: 'the last run (2 h ago) failed: restic backup failed: Fatal: unable to save snapshot: disk full' }] },
  });
  await waitForReady(page);   // a fresh load; the routes stay
  await openSettingsSection(page, 'storage');
  await pollUntil(page, (b) => document.querySelector(`${b} .backup-status`)?.dataset.tone === 'bad', B, { timeout: 8_000 });
  const bad = await page.$eval(`${B} .backup-status`, (e) => e.textContent);
  assert(/No backup for 30 hours/.test(bad) && /disk full/.test(bad), `failing headline + reason: ${bad}`);
  log('failing: red headline with the reason ✓');
}

/** Scenario 6 lives in every other Storage smoke: the isolated server has no backup tool, so its
 *  /api/parley/backup answers 404 and #backup-host stays hidden (asserted in settings-storage). */

/** Download next to Copy: a text file made in the page from the key already
 *  shown (no second reveal), named parley-recovery-key-<box>-<date>.txt. */
export async function assertKeyDownload(page, scope, key, reveals) {
  const before = reveals.length;
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 8_000 }),
    page.click(`${scope} [data-role="recovery-key-panel"] [data-role="download-key"]`),
  ]);
  const name = dl.suggestedFilename();
  assert(/^parley-recovery-key-[a-z0-9-]+-\d{4}-\d{2}-\d{2}\.txt$/.test(name), `file name: ${name}`);
  assert(/^blob:/.test(dl.url()) && !dl.url().includes(key), `served from a blob, the key not in the URL: ${dl.url()}`);
  const path = await dl.path();
  const text = (await import('node:fs')).readFileSync(path, 'utf8');
  assert(text.includes(key) && /parley-box-restore/.test(text) && /backup can be restored/.test(text), `file text: ${text.slice(0, 200)}`);
  assert(reveals.length === before, 'the download asked the server for nothing more');
}
