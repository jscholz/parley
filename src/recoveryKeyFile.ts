/**
 * @fileoverview The recovery key as a small text file the person saves
 * (Download, next to Copy, in Settings › Storage › Backups and the setup
 * wizard's recovery-key step).
 *
 * Built in the browser from the key the page already fetched through the one
 * route that returns it (POST /api/parley/backup/recovery-key with its intent
 * header): there is no download route for the key, so the key never sits in a
 * URL, a server log or a request the browser could replay. The file is handed
 * over through an object URL that is revoked straight after.
 *
 * Pure helpers (name, text) are kept free of the DOM for the unit tests.
 */

/** "redacted.redacted.ts.net" → "redacted"; anything not a plain name → "box". */
export function boxLabel(host: string | null | undefined): string {
  const h = String(host || '').trim().toLowerCase();
  if (!h || h === 'localhost' || /^[\d.]+$/.test(h) || h.includes(':')) return 'box';
  const first = h.split('.')[0].replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '');
  return first || 'box';
}

function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** parley-recovery-key-<box>-<YYYY-MM-DD>.txt */
export function recoveryKeyFileName(host: string | null | undefined, now: Date = new Date()): string {
  return `parley-recovery-key-${boxLabel(host)}-${ymd(now)}.txt`;
}

/** What the file says: the key, what it is for, how to restore with it
 *  (distributions/hermes-box/README.md "Restore"). */
export function recoveryKeyFileText(key: string, host: string | null | undefined, now: Date = new Date()): string {
  const box = boxLabel(host);
  return [
    'Parley box recovery key',
    '=======================',
    '',
    `Box:   ${box === 'box' ? (String(host || '').trim() || 'this box') : box}`,
    `Saved: ${ymd(now)}`,
    '',
    'Recovery key:',
    '',
    `    ${key}`,
    '',
    'What it is for',
    '--------------',
    'Every backup this box makes is encrypted with this key. Without it no',
    'backup can be restored - not by you, not by anyone. Keep this file',
    'somewhere outside the box (a password manager, or printed and filed),',
    'and not in the same place as the backups themselves.',
    '',
    'How to restore',
    '--------------',
    'Into an empty volume, from a box that is not running (see the box',
    'README, "Restore"):',
    '',
    '    docker compose -p <project> -f distributions/hermes-box/compose.yaml down -v',
    '    docker compose -p <project> -f distributions/hermes-box/compose.yaml create',
    '    tar -xf parley-backup-YYYY-MM-DD.tar',
    '    docker run --rm -it -v <project>_parley-box-data:/opt/data \\',
    '      -v "$PWD/parley-backup-YYYY-MM-DD:/restore:ro" \\',
    '      --entrypoint /usr/local/bin/parley-box-restore <image> --from /restore/repo latest',
    '    docker compose -p <project> -f distributions/hermes-box/compose.yaml up -d',
    '',
    'The restore asks for the key above (any case; spaces or dashes are fine),',
    'or takes it from --key-file FILE or -e PARLEY_RECOVERY_KEY.',
    '',
  ].join('\n');
}

/** Save the file. The object URL lives only for the click. */
export function downloadRecoveryKey(key: string, host: string | null | undefined): string {
  const name = recoveryKeyFileName(host);
  const blob = new Blob([recoveryKeyFileText(key, host)], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.hidden = true;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);   // Safari drops a download whose URL is revoked at once
  return name;
}
