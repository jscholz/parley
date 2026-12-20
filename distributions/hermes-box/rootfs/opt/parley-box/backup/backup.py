"""Backups for the Parley box: nightly encrypted restic snapshots of everything
the user owns (all of $HERMES_HOME = /opt/data, secrets included).

Design (distributions/hermes-box/README.md, "Backups"):

* ON by default. A recovery key (the restic repository password) is made at
  first boot; the setup wizard shows it once, Settings > Storage can show it
  again. Without it no backup can be restored.
* First stored INSIDE the data area ($HOME/box-backup/repo): that protects
  against mistakes and damaged files, not against losing the machine. Each
  destination (a folder bind-mounted from the host, any S3-compatible bucket)
  gets a copy of every snapshot (`restic copy`) after each run.
* Live databases are never copied as files: every SQLite database is copied
  with SQLite's online backup API (the image's fixed library, 3.53.4) and the
  memory database is dumped with pg_dump (custom format) from the box's own
  server. Those dumps go into $HOME/box-backup/dumps (part of the snapshot,
  with a MANIFEST.json); the live files are excluded from the raw file set.
* One run at a time (flock), at low CPU and I/O priority.
* Health: the report Settings > Health shows as "backup", and one push when it
  turns FAIL (no success within 26 h, a destination's last copy failed, a
  repository check found damage).

Commands (the proxy and the s6 service call these; nothing here talks to the agent):
  status [--json]            what the UI shows (never a secret)
  run [--reason R] [--detach]  one backup now (+ copies, + maintenance when due)
  watch                      the scheduler: nightly run, weekly prune + check, health every 15 min
  health [--no-alert]        write the health report (exit 0 OK / 1 WARN / 2 FAIL)
  export                     a tar of the encrypted repository on stdout ("Download backup")
  key init|show|ack          make / print / mark-as-saved the recovery key
  dest-add                   add a destination (JSON on stdin; validated with a cheap read)
  dest-remove ID             forget a destination (its data stays where it is)
  restore [...]              parley-box-restore: restore a snapshot into an empty data volume
"""
from __future__ import annotations

import argparse
import contextlib
import ctypes
import fcntl
import json
import os
import pwd
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

# ── constants: the one place for paths, schedule and retention ──────────

HOME = Path(os.environ.get("HERMES_HOME") or "/opt/data")
BK = Path(os.environ.get("PARLEY_BACKUP_DIR") or HOME / "box-backup")
REPO = BK / "repo"                  # the local restic repository (excluded from snapshots)
DUMPS = BK / "dumps"                # database dumps of the current run (included)
STATE = BK / "state"                # status, lock, run log (excluded)
KEY_FILE = BK / "recovery-key"      # the restic password (included: a restore brings it back)
KEY_SAVED = BK / "recovery-key.saved"
DEST_FILE = BK / "destinations.json"  # destinations incl. S3 credentials, mode 600 (included)
STATUS_FILE = STATE / "status.json"
LOCK_FILE = STATE / "lock"
PROGRESS_FILE = STATE / "progress.json"
RUN_LOG = STATE / "run.log"
FOLDER = Path(os.environ.get("PARLEY_BACKUP_FOLDER") or "/backup-folder")  # host folder, bind-mounted
FOLDER_REPO_NAME = "parley-box-backup"
RESTIC = os.environ.get("PARLEY_RESTIC") or "/usr/local/bin/restic"
# The image's fixed SQLite (the Hermes base builds 3.53.4 into /usr/local/lib for the
# WAL-reset bug, https://sqlite.org/wal.html#walresetbug); never anything older than the fix.
SQLITE_LIB = os.environ.get("PARLEY_SQLITE_LIB") or "/usr/local/lib/libsqlite3.so.0"
SQLITE_MIN_VERSION = 3051003
PGBIN = Path(os.environ.get("PGBIN") or "/opt/hindsight/pgsql/bin")
HEALTH_DIR = Path(os.environ.get("PARLEY_HEALTH_STATE_DIR") or HOME / "logs" / "health")
PLATFORM_URL = (os.environ.get("PARLEY_PLATFORM_URL")
                or "http://127.0.0.1:%s" % (os.environ.get("PARLEY_PLATFORM_PORT") or "8645")).rstrip("/")
SNAPSHOT_HOST = "parley-box"        # fixed, so snapshots group the same on every container

RETENTION = {"daily": 7, "weekly": 4, "monthly": 6}
BACKUP_TIME = os.environ.get("PARLEY_BACKUP_TIME") or "03:30"   # local time (TZ), every night
PRUNE_EVERY_DAYS = 7                # `forget --prune` after the first nightly run past this
CHECK_EVERY_DAYS = 7                # `check --read-data-subset` likewise
CHECK_SUBSET = "2%"
STALE_AFTER_H = 26                  # no success for this long = FAIL
FIRST_RUN_AFTER_S = 300             # a box with no backup yet makes one this long after start
HEALTH_EVERY_S = 900
LOCK_WAIT_S = 6 * 3600              # a scheduled run waits this long for a manual run / download

# Relative to HOME. Things that rebuild themselves, and the backups' own files.
EXCLUDES = [
    "box-backup/repo",          # the repository itself
    "box-backup/state",         # run state and lock
    "installs",                 # Hermes' dependency environments (rebuilt from the image's lock)
    "cache/uv",                 # Python package cache (seeded from the image)
    "cache/restic",             # restic's own index cache
    "cache/scratch",            # build scratch
    ".cache",                   # compiled-Python caches
    "parley/speech-cache",      # read-aloud audio, made again on demand
    ".disk_reserve",            # Hermes' emergency ballast file
    "box-backup/before-restore-*",  # data an in-place restore moved aside
    "memory/models",            # the GPU embedding model (3.3 GB), downloaded again when chosen
]
# Live database files are excluded per run (memory/postgres when dumped, each SQLite
# file and its -wal/-shm/-journal); their consistent copies are in box-backup/dumps.

ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"  # Crockford base32: no I, L, O, U

# Shared with memory/embeddings.py (its swap holds it; a dump waits for it).
MEMORY_SWAP_LOCK = ".swap.lock"
MEMORY_CONFIG_FILES = ("embedding.json", "embedding-job.json")
SWAP_LOCK_WAIT_S = 30 * 60
INCOMPLETE_KEEP = 3                # incomplete snapshots kept (newest), apart from the complete ones' retention
MANIFEST_REL = "box-backup/dumps/MANIFEST.json"

EX_BUSY = 75                       # export / run: another run holds the lock


class BackupError(Exception):
    pass


# ── small helpers ───────────────────────────────────────────────────────

def now() -> float:
    return time.time()


def iso(ts: Optional[float]) -> Optional[str]:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat() if ts else None


def _iso_any(v: Any) -> Optional[str]:
    """A stored time (Unix seconds, or already ISO) as ISO 8601."""
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return iso(float(v))
    return v if isinstance(v, str) and v else None


def tz() -> Any:
    name = os.environ.get("TZ") or "UTC"
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo(name.lstrip(":"))
    except Exception:
        return timezone.utc


def tz_name() -> str:
    return (os.environ.get("TZ") or "UTC").lstrip(":")


def write_json(path: Path, data: Any, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def read_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def log(msg: str) -> None:
    print(f"[backup] {msg}", flush=True)


def human(n: Optional[float]) -> str:
    n = float(n or 0)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.0f} {unit}" if unit in ("B", "KB") else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} TB"


def ago(ts: Optional[float]) -> str:
    if not ts:
        return "never"
    s = max(0, int(now() - ts))
    return f"{s} s ago" if s < 120 else f"{s // 60} min ago" if s < 7200 else f"{s // 3600} h ago"


def dir_bytes(path: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            with contextlib.suppress(OSError):
                total += os.lstat(os.path.join(root, name)).st_blocks * 512
    return total


def memory_enabled() -> bool:
    return (os.environ.get("PARLEY_BOX_MEMORY") or "on").strip().lower() not in ("0", "off", "false", "no")


def backups_enabled() -> bool:
    return (os.environ.get("PARLEY_BOX_BACKUPS") or "on").strip().lower() not in ("0", "off", "false", "no")


# ── recovery key ────────────────────────────────────────────────────────

def make_key() -> str:
    raw = "".join(secrets.choice(ALPHABET) for _ in range(30))   # 150 bits
    return "-".join(raw[i:i + 5] for i in range(0, 30, 5))


def normalise_key(text: str) -> str:
    """What a person types back: any case, spaces or dashes -> the canonical form."""
    raw = re.sub(r"[^0-9A-Za-z]", "", text).upper().translate(str.maketrans("ILOU", "110V"))
    if len(raw) != 30:
        return text.strip()   # not one of ours: use exactly as given
    return "-".join(raw[i:i + 5] for i in range(0, 30, 5))


def key_init() -> bool:
    """Make the key if there is none. True when a new one was made."""
    BK.mkdir(parents=True, exist_ok=True)
    os.chmod(BK, 0o700)
    if KEY_FILE.exists() and KEY_FILE.read_text().strip():
        os.chmod(KEY_FILE, 0o600)
        return False
    fd = os.open(KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(make_key() + "\n")
    return True


def key_info() -> Dict[str, Any]:
    made = KEY_FILE.stat().st_mtime if KEY_FILE.exists() else None
    saved = read_json(KEY_SAVED, None)
    return {"exists": made is not None, "created_at": iso(made),
            "acknowledged": bool(saved), "acknowledged_at": (saved or {}).get("at") if isinstance(saved, dict) else None}


# ── destinations: kinds are data (Google Drive is the next kind) ────────
#
# A kind says how to reach its restic repository and what the person types to
# add one. The UI renders `fields` generically, so adding a kind (Google Drive
# through restic's rclone backend once the Google sign-in work lands) is an
# entry here plus its validation, not a new screen.

S3_FIELDS = [
    {"id": "endpoint", "label": "Endpoint", "placeholder": "https://s3.us-east-1.amazonaws.com", "required": True},
    {"id": "bucket", "label": "Bucket", "placeholder": "my-parley-backups", "required": True},
    {"id": "prefix", "label": "Folder in the bucket", "placeholder": FOLDER_REPO_NAME, "required": False},
    {"id": "region", "label": "Region", "placeholder": "optional, e.g. us-east-1", "required": False},
    {"id": "access_key_id", "label": "Access key", "secret": True, "required": True},
    {"id": "secret_access_key", "label": "Secret key", "secret": True, "required": True},
]
SECRET_FIELDS = {"access_key_id", "secret_access_key"}


def folder_state() -> Tuple[bool, str]:
    if not FOLDER.is_dir():
        return False, f"no folder is mounted at {FOLDER} (see distributions/hermes-box/README.md, Backups)"
    if not os.access(FOLDER, os.W_OK):
        return False, f"{FOLDER} is mounted but this box cannot write to it (owner uid {os.getuid()} needs write access)"
    return True, ""


def destination_kinds(dests: List[dict]) -> List[dict]:
    ok, why = folder_state()
    have_folder = any(d.get("kind") == "folder" for d in dests)
    return [
        {"kind": "folder", "label": "A folder on this computer",
         "description": "A folder on the machine running the box, mounted into it. Use a different disk to survive a failed disk.",
         "available": ok and not have_folder, "mounted": ok,
         "unavailable_reason": "already added" if have_folder else why, "path": str(FOLDER), "fields": []},
        {"kind": "s3", "label": "S3-compatible storage",
         "description": "Amazon S3, Backblaze B2, Cloudflare R2, Wasabi, MinIO … — anything that speaks S3.",
         "available": True, "fields": S3_FIELDS},
    ]


def load_dests() -> List[dict]:
    data = read_json(DEST_FILE, {})
    return [d for d in (data.get("destinations") or []) if isinstance(d, dict) and d.get("id")]


def save_dests(dests: List[dict]) -> None:
    write_json(DEST_FILE, {"destinations": dests}, mode=0o600)
    os.chmod(DEST_FILE, 0o600)


def dest_repo(d: dict) -> str:
    if d["kind"] == "folder":
        return str(FOLDER / FOLDER_REPO_NAME)
    if d["kind"] == "s3":
        return f"s3:{d['endpoint'].rstrip('/')}/{d['bucket']}/{(d.get('prefix') or FOLDER_REPO_NAME).strip('/')}"
    raise BackupError(f"unknown destination kind {d.get('kind')!r}")


def dest_env(d: dict) -> Dict[str, str]:
    if d["kind"] == "s3":
        env = {"AWS_ACCESS_KEY_ID": d.get("access_key_id", ""), "AWS_SECRET_ACCESS_KEY": d.get("secret_access_key", "")}
        if d.get("region"):
            env["AWS_DEFAULT_REGION"] = d["region"]
        return env
    return {}


def dest_label(d: dict) -> str:
    if d["kind"] == "folder":
        return f"Folder {FOLDER}"
    if d["kind"] == "s3":
        host = re.sub(r"^https?://", "", d.get("endpoint", "")).rstrip("/")
        return f"{d.get('bucket')} on {host}"
    return d["kind"]


def public_dest(d: dict, st: dict) -> dict:
    """A destination as the UI sees it: never a credential."""
    s = (st.get("destinations") or {}).get(d["id"], {})
    out = {"id": d["id"], "kind": d["kind"], "label": dest_label(d), "added_at": d.get("added_at"),
           # ISO 8601, like every other time in status (review finding 13: Unix seconds
           # read as "Copied NaN days ago" in the browser).
           "last_copy_at": _iso_any(s.get("last_copy_at")), "last_ok_at": _iso_any(s.get("last_ok_at")),
           "ok": s.get("ok"), "error": s.get("error"), "snapshots": s.get("snapshots")}
    if d["kind"] == "s3":
        out.update({"endpoint": d.get("endpoint"), "bucket": d.get("bucket"), "prefix": d.get("prefix") or FOLDER_REPO_NAME})
    if d["kind"] == "folder":
        out["mounted"] = folder_state()[0]
    return out


# ── restic ──────────────────────────────────────────────────────────────

def _scrub(text: str, extra: Optional[Dict[str, str]] = None) -> str:
    """Never let a credential reach a log line or an API response."""
    out = text or ""
    vals = [v for v in (extra or {}).values() if v and len(v) >= 4]
    with contextlib.suppress(OSError):
        vals.append(KEY_FILE.read_text().strip())
    for d in load_dests():
        vals += [d.get(k, "") for k in SECRET_FIELDS if d.get(k)]
    for v in vals:
        if v:
            out = out.replace(v, "***")
    return out


def restic(args: List[str], repo: Optional[str] = None, env: Optional[Dict[str, str]] = None,
           timeout: Optional[float] = None, password_file: Optional[Path] = None,
           low_priority: bool = True) -> subprocess.CompletedProcess:
    full_env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(HOME),
        "RESTIC_PASSWORD_FILE": str(password_file or KEY_FILE),
        "RESTIC_CACHE_DIR": str(HOME / "cache" / "restic"),
        "GOMAXPROCS": os.environ.get("PARLEY_BACKUP_THREADS") or "2",
        "RESTIC_PROGRESS_FPS": "0.2",
        "TZ": os.environ.get("TZ") or "UTC",
    }
    full_env.update(env or {})
    cmd = [RESTIC, "-r", repo or str(REPO)] + args
    if low_priority:
        cmd = ["nice", "-n", "19"] + cmd
        if shutil.which("ionice"):
            cmd = ["ionice", "-c3"] + cmd
    return subprocess.run(cmd, env=full_env, capture_output=True, text=True, timeout=timeout)


# restic retries failed requests for many minutes (that is right for a nightly copy),
# but when a person is waiting on "Check and add", an answer that cannot change
# (wrong key, no such bucket, nothing listening) should end the probe at once.
_FINAL = re.compile(r"signature we calculated does not match|SignatureDoesNotMatch|InvalidAccessKeyId|AccessDenied|"
                    r"Access Denied|NoSuchBucket|bucket does not exist|connection refused|no such host|"
                    r"certificate|tls:|x509", re.I)


def restic_probe(args: List[str], repo: str, env: Dict[str, str], timeout: float = 45) -> subprocess.CompletedProcess:
    full_env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(HOME), "RESTIC_PASSWORD_FILE": str(KEY_FILE),
                "RESTIC_CACHE_DIR": str(HOME / "cache" / "restic"), **env}
    proc = subprocess.Popen([RESTIC, "-r", repo] + args, env=full_env, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True)
    err: List[str] = []
    deadline = now() + timeout
    import selectors
    sel = selectors.DefaultSelector()
    sel.register(proc.stderr, selectors.EVENT_READ)
    while proc.poll() is None and now() < deadline:
        if sel.select(timeout=0.5):
            line = proc.stderr.readline()
            if line:
                err.append(line)
                if _FINAL.search(line):
                    proc.kill()
                    break
    if proc.poll() is None:
        proc.kill()
        if not err or not _FINAL.search(err[-1]):
            err.append(f"Fatal: no answer from the repository within {int(timeout)} s\n")
    out, rest = proc.communicate()
    return subprocess.CompletedProcess(proc.args, proc.returncode if proc.returncode is not None else 1,
                                       out or "", "".join(err) + (rest or ""))


_STACK = re.compile(r"\.go:\d+|^goroutine |^runtime\.|^main\.|^github\.com/|^golang\.org/|^\s*/usr/local/go/|^created by ")


def restic_error(proc: subprocess.CompletedProcess, env: Optional[Dict[str, str]] = None) -> str:
    """The sentence that says what went wrong: Fatal/error lines first, never a Go stack trace."""
    lines = [ln.strip() for ln in (proc.stderr or "").splitlines() if ln.strip() and not _STACK.search(ln.strip())]
    lines = [ln for ln in lines if not re.match(r"^\[\d+:\d+\]|copy started|snapshot [0-9a-f]{8} of ", ln)]
    errs = []
    for ln in (proc.stdout or "").splitlines():
        with contextlib.suppress(ValueError):
            j = json.loads(ln)
            if isinstance(j, dict) and j.get("message_type") == "error":
                errs.append(str((j.get("error") or {}).get("message") or j.get("item") or j))
    pick = ([ln for ln in lines if ln.lower().startswith(("fatal", "error"))]
            or [ln for ln in lines if re.search(r"denied|failed|no space|not found|unable", ln, re.I)] or lines or errs)
    text = " / ".join(pick[-3:]) or f"restic exited {proc.returncode}"
    return _scrub(text, env)[:400]


def ensure_local_repo() -> None:
    if (REPO / "config").exists():
        return
    REPO.parent.mkdir(parents=True, exist_ok=True)
    proc = restic(["init"], timeout=300)
    if proc.returncode != 0:
        raise BackupError("could not create the backup repository: " + restic_error(proc))
    log(f"created the local repository in {REPO}")


def repo_snapshots(repo: Optional[str] = None, env: Optional[Dict[str, str]] = None) -> List[dict]:
    proc = restic(["snapshots", "--json", "--no-lock"], repo=repo, env=env, timeout=600)
    if proc.returncode != 0:
        raise BackupError(restic_error(proc, env))
    data = json.loads(proc.stdout or "[]")
    return data if isinstance(data, list) else []


# ── consistent database copies ─────────────────────────────────────────

class _SQLite:
    """The fixed shared SQLite through ctypes: its online backup API copies a live
    database page by page under a read transaction, so a writer is never blocked
    (WAL) and the copy is a consistent point in time."""

    OK, BUSY, LOCKED, DONE, ROW = 0, 5, 6, 101, 100
    OPEN_READONLY, OPEN_READWRITE, OPEN_CREATE = 0x1, 0x2, 0x4

    def __init__(self, path: str = SQLITE_LIB):
        lib = ctypes.CDLL(path)
        lib.sqlite3_libversion_number.restype = ctypes.c_int
        lib.sqlite3_libversion.restype = ctypes.c_char_p
        self.version_number = lib.sqlite3_libversion_number()
        self.version = lib.sqlite3_libversion().decode()
        if self.version_number < SQLITE_MIN_VERSION:
            raise BackupError(f"{path} is SQLite {self.version}, which has the WAL-reset bug; refusing to use it")
        vp, cp, ci = ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int
        lib.sqlite3_open_v2.argtypes = [cp, ctypes.POINTER(vp), ci, cp]
        lib.sqlite3_close_v2.argtypes = [vp]
        lib.sqlite3_busy_timeout.argtypes = [vp, ci]
        lib.sqlite3_errmsg.argtypes = [vp]
        lib.sqlite3_errmsg.restype = cp
        lib.sqlite3_backup_init.argtypes = [vp, cp, vp, cp]
        lib.sqlite3_backup_init.restype = vp
        lib.sqlite3_backup_step.argtypes = [vp, ci]
        lib.sqlite3_backup_finish.argtypes = [vp]
        lib.sqlite3_prepare_v2.argtypes = [vp, cp, ci, ctypes.POINTER(vp), ctypes.POINTER(cp)]
        lib.sqlite3_step.argtypes = [vp]
        lib.sqlite3_column_text.argtypes = [vp, ci]
        lib.sqlite3_column_text.restype = cp
        lib.sqlite3_finalize.argtypes = [vp]
        self.lib = lib

    def _open(self, path: Path, flags: int) -> ctypes.c_void_p:
        db = ctypes.c_void_p()
        rc = self.lib.sqlite3_open_v2(str(path).encode(), ctypes.byref(db), flags, None)
        if rc != self.OK:
            msg = self.lib.sqlite3_errmsg(db).decode(errors="replace") if db else f"rc={rc}"
            self.lib.sqlite3_close_v2(db)
            raise BackupError(f"open {path}: {msg}")
        self.lib.sqlite3_busy_timeout(db, 30_000)
        return db

    def _query_one(self, db: ctypes.c_void_p, sql: str) -> str:
        stmt = ctypes.c_void_p()
        if self.lib.sqlite3_prepare_v2(db, sql.encode(), -1, ctypes.byref(stmt), None) != self.OK:
            raise BackupError(self.lib.sqlite3_errmsg(db).decode(errors="replace"))
        try:
            rows = []
            while self.lib.sqlite3_step(stmt) == self.ROW:
                v = self.lib.sqlite3_column_text(stmt, 0)
                rows.append(v.decode(errors="replace") if v else "")
            return "\n".join(rows)
        finally:
            self.lib.sqlite3_finalize(stmt)

    def copy(self, src: Path, dst: Path) -> None:
        dst.parent.mkdir(parents=True, exist_ok=True)
        with contextlib.suppress(FileNotFoundError):
            dst.unlink()
        s = self._open(src, self.OPEN_READONLY)
        d = None
        try:
            d = self._open(dst, self.OPEN_READWRITE | self.OPEN_CREATE)
            deadline = now() + 120
            while True:
                b = self.lib.sqlite3_backup_init(d, b"main", s, b"main")
                if not b:
                    raise BackupError(f"backup {src}: {self.lib.sqlite3_errmsg(d).decode(errors='replace')}")
                rc = self.lib.sqlite3_backup_step(b, -1)   # the whole database in one consistent step
                self.lib.sqlite3_backup_finish(b)
                if rc == self.DONE:
                    break
                if rc in (self.BUSY, self.LOCKED) and now() < deadline:
                    time.sleep(1)
                    continue
                raise BackupError(f"backup {src}: step rc={rc} {self.lib.sqlite3_errmsg(s).decode(errors='replace')}")
            check = self._query_one(d, "PRAGMA quick_check")
            if check.strip() != "ok":
                raise BackupError(f"the copy of {src.name} failed its integrity check: {check[:200]}")
        finally:
            if d is not None:
                self.lib.sqlite3_close_v2(d)
            self.lib.sqlite3_close_v2(s)
        for suffix in ("-wal", "-shm", "-journal"):
            with contextlib.suppress(FileNotFoundError):
                Path(str(dst) + suffix).unlink()


def _excluded(rel: str) -> bool:
    return any(rel == e or rel.startswith(e + "/") for e in EXCLUDES + ["box-backup", "memory/postgres"])


def find_sqlite(home: Path = HOME) -> List[Path]:
    found = []
    for root, dirs, files in os.walk(home):
        rel_root = os.path.relpath(root, home)
        rel_root = "" if rel_root == "." else rel_root
        dirs[:] = [d for d in dirs if not _excluded(os.path.join(rel_root, d)) and not os.path.islink(os.path.join(root, d))]
        for name in files:
            if name.endswith(("-wal", "-shm", "-journal")):
                continue
            p = Path(root) / name
            try:
                if p.is_symlink() or p.stat().st_size < 512:
                    continue
                with open(p, "rb") as f:
                    if f.read(16) != b"SQLite format 3\x00":
                        continue
            except OSError:
                continue
            if not _excluded(os.path.relpath(p, home)):
                found.append(p)
    return sorted(found)


def pg_settings() -> Dict[str, str]:
    port = os.environ.get("PARLEY_MEMORY_DB_PORT") or "8766"
    pw = ""
    with contextlib.suppress(OSError):
        pw = (HOME / "memory" / "db-password").read_text().strip()
    return {"port": port, "password": pw}


def pg_running(port: str) -> bool:
    if not (PGBIN / "pg_isready").exists():
        return False
    return subprocess.run([str(PGBIN / "pg_isready"), "-q", "-h", "127.0.0.1", "-p", port],
                          capture_output=True, timeout=10).returncode == 0


@contextlib.contextmanager
def memory_swap_lock(wait_s: float) -> Iterator[bool]:
    """The lock memory/embeddings.py holds from a model change's swap until its choice
    file follows (review finding 5): the dump and the embedding choice it is paired
    with are taken under it, so a snapshot never pairs old vectors with a new model."""
    path = HOME / "memory" / MEMORY_SWAP_LOCK
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    got = False
    deadline = now() + wait_s
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                got = True
                break
            except BlockingIOError:
                if now() >= deadline:
                    break
                time.sleep(2)
        yield got
    finally:
        if got:
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def make_dumps(progress) -> Tuple[dict, List[str], List[str]]:
    """Dump every live database into DUMPS. Returns (manifest, extra excludes, errors).

    Any error makes the snapshot INCOMPLETE (manifest "complete": false, restic tag
    "incomplete"): it is still taken (the files in it are worth having), but a
    restore of "latest" skips it and retention never lets it push out a complete
    one (review finding 1)."""
    shutil.rmtree(DUMPS, ignore_errors=True)
    (DUMPS / "sqlite").mkdir(parents=True)
    manifest: Dict[str, Any] = {"format": 2, "made_at": iso(now()), "home": str(HOME), "sqlite": [], "postgres": None,
                                "postgres_expected": False, "memory_config": [], "complete": False, "missing": []}
    excludes: List[str] = []
    errors: List[str] = []
    progress("copying chat databases")
    lib = _SQLite()
    manifest["sqlite_library"] = lib.version
    for db in find_sqlite():
        rel = os.path.relpath(db, HOME)
        try:
            lib.copy(db, DUMPS / "sqlite" / rel)
            manifest["sqlite"].append(rel)
            excludes += [str(db)] + [str(db) + s for s in ("-wal", "-shm", "-journal")]
        except Exception as e:  # the live file stays in the raw set as a last resort
            errors.append(f"{rel}: {e}")
    pgdata = HOME / "memory" / "postgres"
    if (pgdata / "PG_VERSION").exists():
        manifest["postgres_expected"] = True
        pg = pg_settings()
        with memory_swap_lock(SWAP_LOCK_WAIT_S) as got_swap:
            _dump_postgres(progress, pg, pgdata, got_swap, manifest, excludes, errors)
    manifest["complete"] = not errors
    manifest["missing"] = [_scrub(e)[:300] for e in errors]
    write_json(DUMPS / "MANIFEST.json", manifest)
    return manifest, excludes, errors


def _copy_memory_config(manifest: dict) -> None:
    """The embedding choice and job files as they were at the dump (under the swap lock)."""
    out = DUMPS / "memory-config"
    out.mkdir(parents=True, exist_ok=True)
    for name in MEMORY_CONFIG_FILES:
        src = HOME / "memory" / name
        if src.exists():
            shutil.copy2(src, out / name)
            manifest["memory_config"].append(name)


def _dump_postgres(progress, pg: Dict[str, str], pgdata: Path, got_swap: bool, manifest: dict,
                   excludes: List[str], errors: List[str]) -> None:
    if not got_swap:
        errors.append("memory database: a change of memory model was switching over for "
                      f"{SWAP_LOCK_WAIT_S // 60} min, so it could not be dumped")
        excludes.append(str(pgdata))
    elif pg_running(pg["port"]):
        progress("dumping the memory database")
        out = DUMPS / "postgres" / "hindsight.dump"
        out.parent.mkdir(parents=True)
        cmd = [str(PGBIN / "pg_dump"), "-h", "127.0.0.1", "-p", pg["port"], "-U", "hindsight", "-d", "hindsight",
               "--format=custom", "--compress=0", "--file", str(out),   # restic compresses and deduplicates
               # a re-index in progress: its side table rebuilds itself (resumable)
               "--exclude-table-data=public.parley_embed_stage"]
        proc = subprocess.run(["ionice", "-c3", "nice", "-n", "19"] + cmd if shutil.which("ionice") else cmd,
                              env={**os.environ, "PGPASSWORD": pg["password"]}, capture_output=True, text=True, timeout=3600)
        if proc.returncode == 0:
            manifest["postgres"] = {"method": "pg_dump", "database": "hindsight", "file": "postgres/hindsight.dump",
                                    "version": (pgdata / "PG_VERSION").read_text().strip()}
            _copy_memory_config(manifest)
            excludes.append(str(pgdata))
        else:
            errors.append("memory database: pg_dump failed: " + _scrub(proc.stderr.strip())[:300])
            excludes.append(str(pgdata))   # a running server's files are never a consistent copy
    elif memory_enabled():
        errors.append("memory database: the server is not running, so it could not be dumped")
        excludes.append(str(pgdata))
    else:
        # Memory is off and its server stopped: the files at rest are consistent.
        manifest["postgres"] = {"method": "files", "path": "memory/postgres"}
        _copy_memory_config(manifest)


def _glob_escape(p: str) -> str:
    return re.sub(r"([\[\]*?\\])", r"\\\1", p)


# ── one run ─────────────────────────────────────────────────────────────

@contextlib.contextmanager
def run_lock(wait_s: float) -> Iterator[bool]:
    STATE.mkdir(parents=True, exist_ok=True)
    fd = os.open(LOCK_FILE, os.O_RDWR | os.O_CREAT, 0o600)
    got = False
    deadline = now() + wait_s
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                got = True
                break
            except BlockingIOError:
                if now() >= deadline:
                    break
                time.sleep(5)
        yield got
    finally:
        if got:
            with contextlib.suppress(OSError):
                PROGRESS_FILE.unlink()
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def lock_held() -> bool:
    if not LOCK_FILE.exists():
        return False
    fd = os.open(LOCK_FILE, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    except BlockingIOError:
        return True
    finally:
        os.close(fd)


def load_status() -> dict:
    st = read_json(STATUS_FILE, {})
    return st if isinstance(st, dict) else {}


def save_status(st: dict) -> None:
    write_json(STATUS_FILE, st)


def snapshot(excludes: List[str], reason: str, complete: bool = True) -> Tuple[dict, List[str]]:
    exclude_file = STATE / "excludes.txt"
    lines = [str(HOME / e) for e in EXCLUDES] + [_glob_escape(e) for e in excludes]
    exclude_file.write_text("\n".join(lines) + "\n")
    proc = restic(["backup", str(HOME), "--json", "--host", SNAPSHOT_HOST, "--tag", "parley-box", "--tag", reason,
                   "--tag", "complete" if complete else "incomplete",
                   "--exclude-file", str(exclude_file)], timeout=12 * 3600)
    summary: dict = {}
    warnings: List[str] = []
    for ln in (proc.stdout or "").splitlines():
        try:
            j = json.loads(ln)
        except ValueError:
            continue
        if j.get("message_type") == "summary":
            summary = j
        elif j.get("message_type") == "error":
            warnings.append(_scrub(f"{j.get('item')}: {(j.get('error') or {}).get('message')}")[:200])
    if proc.returncode == 3 and summary.get("snapshot_id"):
        # restic made the snapshot but could not read some files.
        return summary, warnings or ["some files could not be read"]
    if proc.returncode != 0 or not summary.get("snapshot_id"):
        raise BackupError("restic backup failed: " + restic_error(proc))
    return summary, warnings


def copy_to(d: dict) -> Dict[str, Any]:
    env = dest_env(d)
    repo = dest_repo(d)
    res: Dict[str, Any] = {"last_copy_at": now()}
    try:
        if d["kind"] == "folder" and not folder_state()[0]:
            raise BackupError(folder_state()[1])
        proc = restic(["copy", "--from-repo", str(REPO), "--from-password-file", str(KEY_FILE)],
                      repo=repo, env=env, timeout=12 * 3600)
        if proc.returncode != 0:
            raise BackupError(restic_error(proc, env))
        res.update(ok=True, error=None, last_ok_at=now())
        with contextlib.suppress(Exception):
            res["snapshots"] = len(repo_snapshots(repo, env))
    except subprocess.TimeoutExpired:
        res.update(ok=False, error="the copy did not finish within 12 h")
    except Exception as e:
        res.update(ok=False, error=_scrub(str(e), env)[:400])
    return res


def forget_prune(repo: Optional[str] = None, env: Optional[Dict[str, str]] = None) -> Optional[str]:
    """Retention applies to COMPLETE snapshots only; incomplete ones are thinned to
    the newest few on their own, so a run of failed memory dumps can never push the
    last good snapshot out of the daily/weekly/monthly slots (review finding 1)."""
    err = tag_untagged(repo, env)
    if err:
        return err
    proc = restic(["forget", "--host", SNAPSHOT_HOST, "--tag", "incomplete", "--keep-last", str(INCOMPLETE_KEEP)],
                  repo=repo, env=env, timeout=3600)
    if proc.returncode != 0:
        return restic_error(proc, env)
    args = ["forget", "--prune", "--host", SNAPSHOT_HOST, "--tag", "complete"]
    for k, v in RETENTION.items():
        args += [f"--keep-{k}", str(v)]
    proc = restic(args, repo=repo, env=env, timeout=12 * 3600)
    return None if proc.returncode == 0 else restic_error(proc, env)


def snapshot_complete(snap: dict, repo: Optional[str], env: Optional[Dict[str, str]],
                      password_file: Optional[Path] = None) -> bool:
    """Whether a snapshot holds every database it should. Tagged since review finding 1;
    an older snapshot is judged by its manifest (a box whose memory had a password
    but whose manifest has no memory dump is missing its memory)."""
    tags = snap.get("tags") or []
    if "incomplete" in tags:
        return False
    if "complete" in tags:
        return True
    home = (snap.get("paths") or [str(HOME)])[0].rstrip("/")
    proc = restic(["dump", "--no-lock", snap["id"], f"{home}/{MANIFEST_REL}"], repo=repo, env=env,
                  password_file=password_file, low_priority=False, timeout=600)
    try:
        manifest = json.loads(proc.stdout) if proc.returncode == 0 else None
    except ValueError:
        manifest = None
    if not isinstance(manifest, dict):
        return False
    if "complete" in manifest:
        return bool(manifest["complete"])
    if manifest.get("postgres"):
        return True
    pw = restic(["dump", "--no-lock", snap["id"], f"{home}/memory/db-password"], repo=repo, env=env,
                password_file=password_file, low_priority=False, timeout=600)
    return pw.returncode != 0          # memory existed, its database is not in the snapshot


def tag_untagged(repo: Optional[str] = None, env: Optional[Dict[str, str]] = None) -> Optional[str]:
    """Snapshots from before the complete/incomplete tags get the one their manifest earns."""
    try:
        snaps = repo_snapshots(repo, env)
    except BackupError as e:
        return str(e)
    for s in snaps:
        tags = s.get("tags") or []
        if "complete" in tags or "incomplete" in tags:
            continue
        tag = "complete" if snapshot_complete(s, repo, env) else "incomplete"
        proc = restic(["tag", "--add", tag, s["id"]], repo=repo, env=env, timeout=600)
        if proc.returncode != 0:
            return restic_error(proc, env)
    return None


def run_backup(reason: str, wait_s: float) -> Dict[str, Any]:
    with run_lock(wait_s) as got:
        if not got:
            return {"ok": False, "busy": True, "error": "another backup is running"}
        with contextlib.suppress(OSError):
            os.nice(19)
        started = now()

        def progress(phase: str) -> None:
            write_json(PROGRESS_FILE, {"phase": phase, "started_at": iso(started), "reason": reason, "pid": os.getpid()})
            log(phase)

        progress("starting")
        rec: Dict[str, Any] = {"started_at": started, "reason": reason, "ok": False, "error": None, "warnings": []}
        st = load_status()
        took_snapshot = False
        try:
            key_init()
            ensure_local_repo()
            manifest, excludes, dump_errors = make_dumps(progress)
            progress("taking the snapshot")
            summary, warnings = snapshot(excludes, reason, complete=bool(manifest.get("complete")))
            took_snapshot = True
            rec.update(snapshot_id=summary.get("snapshot_id"), files_new=summary.get("files_new"),
                       files_changed=summary.get("files_changed"), bytes_added=summary.get("data_added"),
                       bytes_total=summary.get("total_bytes_processed"), warnings=warnings[:10])
            if dump_errors:
                rec["incomplete"] = True
                rec["error"] = ("incomplete snapshot (a restore of the latest backup skips it): "
                                + "; ".join(dump_errors))[:500]
            else:
                rec["ok"] = True
        except Exception as e:
            rec["error"] = _scrub(str(e))[:500]
        finally:
            shutil.rmtree(DUMPS, ignore_errors=True)
        rec["finished_at"] = now()
        st["last_run"] = rec
        if rec["ok"]:
            st["last_success_at"] = rec["finished_at"]
        save_status(st)

        dests = load_dests()
        if took_snapshot:
            dstat = st.setdefault("destinations", {})
            for d in dests:
                progress(f"copying to {dest_label(d)}")
                prev = dstat.get(d["id"], {})
                dstat[d["id"]] = {**prev, **copy_to(d)}
                save_status(st)
        # Weekly maintenance, after a nightly (or first-of-the-week) run.
        if took_snapshot and now() - (st.get("last_prune_at") or 0) > (PRUNE_EVERY_DAYS - 0.5) * 86400:
            progress("thinning out old snapshots")
            err = forget_prune()
            st["last_prune_at"], st["last_prune_error"] = now(), err
            for d in dests:
                if (st.get("destinations") or {}).get(d["id"], {}).get("ok"):
                    derr = forget_prune(dest_repo(d), dest_env(d))
                    if derr:
                        st["destinations"][d["id"]].update(ok=False, error="thinning old snapshots failed: " + derr)
        if took_snapshot and now() - (st.get("last_check_at") or 0) > (CHECK_EVERY_DAYS - 0.5) * 86400:
            progress("checking the repository")
            proc = restic(["check", f"--read-data-subset={CHECK_SUBSET}"], timeout=6 * 3600)
            st["last_check_at"] = now()
            st["last_check_ok"] = proc.returncode == 0
            st["last_check_error"] = None if proc.returncode == 0 else restic_error(proc)
        progress("measuring")
        st["repo"] = {"bytes": dir_bytes(REPO), "measured_at": now()}
        with contextlib.suppress(Exception):
            snaps = repo_snapshots()
            st["repo"].update(snapshots=len(snaps), latest_at=(snaps[-1].get("time") if snaps else None))
        save_status(st)
        log(("ok" if rec["ok"] else "FAILED: " + str(rec["error"])) + f" ({rec['finished_at'] - started:.0f}s)")
        health(alert=True)
        return {"ok": rec["ok"], "error": rec["error"]}


def detach(argv: List[str]) -> None:
    """Start `argv` (a run) in its own session, outlive the caller, log to RUN_LOG."""
    STATE.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        if RUN_LOG.stat().st_size > 2_000_000:
            RUN_LOG.replace(RUN_LOG.with_suffix(".log.1"))
    out = open(RUN_LOG, "a")
    subprocess.Popen([sys.executable, os.path.abspath(__file__)] + argv, stdin=subprocess.DEVNULL,
                     stdout=out, stderr=subprocess.STDOUT, start_new_session=True, close_fds=True)


# ── health (Settings > Health "backup"; same files as memory/health.py) ─

def health_lines(st: dict) -> List[Tuple[str, str, str]]:
    res: List[Tuple[str, str, str]] = []
    if not backups_enabled():
        return [("WARN", "backups", "backups are turned off (PARLEY_BOX_BACKUPS=off)")]
    last_ok = st.get("last_success_at")
    run = st.get("last_run") or {}
    key = key_info()
    started = (KEY_FILE.stat().st_mtime if KEY_FILE.exists() else now())
    if last_ok and now() - last_ok <= STALE_AFTER_H * 3600:
        res.append(("OK", "last-backup", f"last backup {ago(last_ok)}"))
    elif last_ok:
        res.append(("FAIL", "last-backup", f"no successful backup for {int((now() - last_ok) // 3600)} h (last {ago(last_ok)})"))
    elif now() - started > STALE_AFTER_H * 3600 or (run and not run.get("ok")):
        res.append(("FAIL", "last-backup", "no backup has ever succeeded"))
    else:
        res.append(("OK", "last-backup", "no backup yet — the first one runs a few minutes after the box starts"))
    if run and not run.get("ok") and run.get("error"):
        lvl = "FAIL" if not last_ok or now() - last_ok > STALE_AFTER_H * 3600 else "WARN"
        res.append((lvl, "last-run", f"the last run ({ago(run.get('finished_at'))}) failed: {run['error']}"))
    elif run.get("warnings"):
        res.append(("WARN", "last-run", f"the last run skipped files it could not read: {'; '.join(run['warnings'][:3])}"))
    dests = load_dests()
    for d in dests:
        s = (st.get("destinations") or {}).get(d["id"]) or {}
        if s.get("ok") is False:
            res.append(("FAIL", "destination", f"{dest_label(d)}: the last copy FAILED ({ago(s.get('last_copy_at'))}): {s.get('error')}"))
        elif s.get("ok"):
            res.append(("OK", "destination", f"{dest_label(d)}: copied {ago(s.get('last_ok_at'))}"))
        else:
            res.append(("OK", "destination", f"{dest_label(d)}: added, first copy with the next backup"))
    if not dests:
        res.append(("OK", "where", "backups are kept on this machine only: they protect against mistakes and damaged "
                                   "files, not against losing the machine (add a destination in Settings > Storage)"))
    if st.get("last_check_ok") is False:
        res.append(("FAIL", "check", f"the repository check found a problem ({ago(st.get('last_check_at'))}): {st.get('last_check_error')}"))
    if st.get("last_prune_error"):
        res.append(("WARN", "prune", f"thinning out old snapshots failed: {st['last_prune_error']}"))
    if not key["acknowledged"]:
        res.append(("WARN", "recovery-key", "the recovery key has not been saved yet (Settings > Storage > Show recovery key)"))
    return res


def health(alert: bool) -> Tuple[str, str]:
    st = load_status()
    results = health_lines(st)
    worst = "FAIL" if any(r[0] == "FAIL" for r in results) else "WARN" if any(r[0] == "WARN" for r in results) else "OK"
    icon = {"OK": "✅", "WARN": "🟡", "FAIL": "🔴"}[worst]
    n = {s: sum(1 for r in results if r[0] == s) for s in ("FAIL", "WARN", "OK")}
    lines = [f"{icon} backup health — {time.strftime('%Y-%m-%d %H:%M')} — {n['FAIL']} FAIL · {n['WARN']} WARN · {n['OK']} OK"]
    for level in ("FAIL", "WARN", "OK"):
        lines += [f"{level:<4} {rid} — {detail}" for lv, rid, detail in results if lv == level]
    report = "\n".join(lines) + "\n"
    HEALTH_DIR.mkdir(parents=True, exist_ok=True)
    tmp = HEALTH_DIR / ".backup.report.tmp"
    tmp.write_text(report)
    tmp.replace(HEALTH_DIR / "backup.report.txt")
    (HEALTH_DIR / "backup.last-run").write_text(f"{int(now())} {worst}\n")
    if alert:
        alert_on_transition(worst, report)
    return worst, report


def _token() -> str:
    tok = os.environ.get("PARLEY_PLATFORM_TOKEN", "")
    with contextlib.suppress(OSError):
        for line in (HOME / ".env").read_text().splitlines():
            if line.startswith("PARLEY_PLATFORM_TOKEN="):
                tok = line.split("=", 1)[1].strip()
    return tok


def alert_on_transition(worst: str, report: str) -> None:
    """One push when backups go to FAIL, not one every 15 minutes while they stay there."""
    marker = HEALTH_DIR / "backup.alerted"
    if worst != "FAIL":
        marker.unlink(missing_ok=True)
        return
    if marker.exists():
        return
    first = next((ln for ln in report.splitlines() if ln.startswith("FAIL")), "backup check failed")
    body = json.dumps({"title": "Backups are failing", "body": first[5:][:240], "tag": "parley-backup"}).encode()
    req = urllib.request.Request(PLATFORM_URL + "/v1/push/system", data=body, method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": "Bearer " + _token()})
    try:
        with urllib.request.urlopen(req, timeout=10):
            pass
        marker.write_text(str(int(now())))
    except Exception as e:
        log(f"push failed: {e.__class__.__name__}")


# ── schedule ────────────────────────────────────────────────────────────

def _slot(day: datetime) -> datetime:
    hh, _, mm = BACKUP_TIME.partition(":")
    return day.replace(hour=int(hh), minute=int(mm or 0), second=0, microsecond=0)


def next_run_at(st: dict) -> datetime:
    local = datetime.now(tz())
    slot = _slot(local)
    if st.get("last_slot") == slot.isoformat() or local >= slot + timedelta(hours=20):
        slot = _slot(local + timedelta(days=1))
    return slot


def due_slot(st: dict) -> Optional[str]:
    local = datetime.now(tz())
    slot = _slot(local)
    if local >= slot and st.get("last_slot") != slot.isoformat():
        return slot.isoformat()
    return None


def watch() -> None:
    log(f"scheduler: every night at {BACKUP_TIME} ({tz_name()}); keep {RETENTION}; health every {HEALTH_EVERY_S // 60} min")
    started = now()
    last_health = 0.0
    st = load_status()
    if "last_slot" not in st:
        # A new box does not "catch up" on tonight's slot it was not alive for; its
        # first backup is the one a few minutes after start (below).
        local = datetime.now(tz())
        st["last_slot"] = (_slot(local) if local >= _slot(local) else _slot(local - timedelta(days=1))).isoformat()
        save_status(st)
    time.sleep(30)
    while True:
        try:
            if backups_enabled() and now() - started > FIRST_RUN_AFTER_S:
                st = load_status()
                slot = due_slot(st)
                if slot:
                    st["last_slot"] = slot
                    save_status(st)
                    run_backup("nightly", LOCK_WAIT_S)
                    last_health = now()
                elif (not st.get("last_success_at")
                      and now() - ((st.get("last_run") or {}).get("finished_at") or 0) > 6 * 3600):
                    run_backup("first", 60)
                    last_health = now()
            if now() - last_health >= HEALTH_EVERY_S:
                health(alert=True)
                last_health = now()
        except Exception as e:  # never let the scheduler die quietly
            log(f"scheduler error: {e.__class__.__name__}: {_scrub(str(e))}")
        time.sleep(60)


# ── status for the UI ───────────────────────────────────────────────────

def status() -> Dict[str, Any]:
    st = load_status()
    dests = load_dests()
    run = dict(st.get("last_run") or {})
    for k in ("started_at", "finished_at"):
        run[k] = iso(run.get(k))
    running = read_json(PROGRESS_FILE, None) if lock_held() else None
    worst = "OK"
    lines = health_lines(st)
    if any(r[0] == "FAIL" for r in lines):
        worst = "FAIL"
    elif any(r[0] == "WARN" for r in lines):
        worst = "WARN"
    repo = dict(st.get("repo") or {})
    return {
        "available": True,
        "enabled": backups_enabled(),
        "schedule": {"time": BACKUP_TIME, "tz": tz_name(), "next_at": next_run_at(st).isoformat()},
        "retention": RETENTION,
        "running": running,
        "last_run": run if st.get("last_run") else None,
        "last_success_at": iso(st.get("last_success_at")),
        "stale_after_hours": STALE_AFTER_H,
        "repo": {"bytes": repo.get("bytes"), "snapshots": repo.get("snapshots"), "latest_at": repo.get("latest_at"),
                 "measured_at": iso(repo.get("measured_at"))},
        "local_only": not dests,
        "recovery_key": key_info(),
        "destinations": [public_dest(d, st) for d in dests],
        "destination_kinds": destination_kinds(dests),
        "last_check": {"at": iso(st.get("last_check_at")), "ok": st.get("last_check_ok")},
        "health": {"worst": worst, "lines": [{"level": lv, "id": i, "text": t} for lv, i, t in lines]},
    }


# ── destinations ────────────────────────────────────────────────────────

def _clean_s3(body: dict) -> dict:
    d = {"kind": "s3"}
    for f in S3_FIELDS:
        v = body.get(f["id"])
        v = v.strip() if isinstance(v, str) else ""
        if f.get("required") and not v:
            raise BackupError(f"{f['label']} is required")
        if v:
            d[f["id"]] = v
    ep = d["endpoint"]
    if not re.match(r"^https?://", ep):
        ep = "https://" + ep
    if not re.match(r"^https?://[A-Za-z0-9.\-]+(:\d+)?/?$", ep):
        raise BackupError("the endpoint should look like https://s3.example.com")
    d["endpoint"] = ep.rstrip("/")
    if not re.match(r"^[a-z0-9][a-z0-9.\-]{1,62}$", d["bucket"]):
        raise BackupError("that does not look like a bucket name (lowercase letters, digits, dots and dashes)")
    if d.get("prefix"):
        d["prefix"] = d["prefix"].strip("/")
        if not re.match(r"^[A-Za-z0-9._\-/]+$", d["prefix"]):
            raise BackupError("the folder in the bucket may use letters, digits and . _ - /")
    return d


def _explain(proc: subprocess.CompletedProcess, env: Dict[str, str]) -> str:
    text = restic_error(proc, env)
    low = text.lower()
    if ("accessdenied" in low or "access denied" in low or "403" in low or "invalidaccesskeyid" in low
            or "signaturedoesnotmatch" in low or "signature we calculated" in low):
        return "access denied — check the access key, the secret key, and that the key may use this bucket"
    if "nosuchbucket" in low or "bucket does not exist" in low or "specified bucket does not exist" in low:
        return "the bucket does not exist (create it first)"
    if "no such host" in low or "connection refused" in low or "i/o timeout" in low or "dial tcp" in low or "no answer" in low:
        return "could not reach the endpoint — check the address"
    if "certificate" in low or "x509" in low or "tls:" in low:
        return "the endpoint's HTTPS certificate was not accepted"
    return text


def dest_add(body: dict) -> Dict[str, Any]:
    kind = body.get("kind")
    dests = load_dests()
    if kind == "folder":
        ok, why = folder_state()
        if not ok:
            raise BackupError(why)
        if any(d["kind"] == "folder" for d in dests):
            raise BackupError("the folder is already a destination")
        probe = FOLDER / f".parley-write-test-{os.getpid()}"
        try:
            probe.write_text("ok")
            probe.unlink()
        except OSError as e:
            raise BackupError(f"cannot write to {FOLDER}: {e.strerror}")
        d = {"kind": "folder"}
    elif kind == "s3":
        d = _clean_s3(body)
        if any(x["kind"] == "s3" and dest_repo(x) == dest_repo(d) for x in dests):
            raise BackupError("that bucket and folder are already a destination")
    else:
        raise BackupError("unknown destination kind")
    key_init()
    ensure_local_repo()
    env = dest_env(d)
    repo = dest_repo(d)
    # The cheap read: does a repository answer there, and does our key open it?
    proc = restic_probe(["cat", "config", "--no-lock"], repo, env)
    if proc.returncode == 0:
        note = "found earlier backups made with this recovery key there; new ones are added beside them"
    elif proc.returncode == 12 or "wrong password" in (proc.stderr or "").lower():
        raise BackupError("that location already holds backups made with a different recovery key")
    elif proc.returncode == 10 or re.search(r"does not exist|Is there a repository|unable to open config", proc.stderr or "", re.I):
        if d["kind"] == "s3" and re.search(r"NoSuchBucket|bucket does not exist", proc.stderr or "", re.I):
            raise BackupError(_explain(proc, env))
        init = restic_probe(["init", "--from-repo", str(REPO), "--from-password-file", str(KEY_FILE),
                             "--copy-chunker-params"], repo, env, timeout=120)
        if init.returncode != 0:
            raise BackupError(_explain(init, env))
        note = "ready; the first copy starts now"
    else:
        raise BackupError(_explain(proc, env))
    d.update(id=uuid.uuid4().hex[:12], added_at=iso(now()))
    dests.append(d)
    save_dests(dests)
    st = load_status()
    st.setdefault("destinations", {})[d["id"]] = {}
    save_status(st)
    log(f"destination added: {dest_label(d)}")
    detach(["run", "--reason", "destination-added"])
    return {"ok": True, "destination": public_dest(d, st), "note": note}


def dest_remove(dest_id: str) -> Dict[str, Any]:
    dests = load_dests()
    keep = [d for d in dests if d["id"] != dest_id]
    if len(keep) == len(dests):
        raise BackupError("no such destination")
    save_dests(keep)
    st = load_status()
    (st.get("destinations") or {}).pop(dest_id, None)
    save_status(st)
    health(alert=False)
    return {"ok": True}


# ── export ("Download backup") ──────────────────────────────────────────

README = """Parley box backup — {date}

repo/ is an encrypted restic repository (https://restic.net) holding every
snapshot this box had when the file was made (newest: {latest}).
It opens with the box's RECOVERY KEY, typed exactly as shown in Parley
(Settings > Storage > Show recovery key), uppercase with its dashes.

Into a new box (restores chats, settings, sign-ins, memory and files):
  docker run --rm -v <volume>:/opt/data -v "$PWD/{name}:/restore:ro" \\
    --entrypoint /usr/local/bin/parley-box-restore <image> --from /restore/repo latest
  then start the box.

With plain restic (any computer):
  restic -r {name}/repo snapshots
  restic -r {name}/repo restore latest --target ./restored
  The files are in restored/opt/data. Databases are in
  restored/opt/data/box-backup/dumps (see MANIFEST.json there): each SQLite
  file under dumps/sqlite/<path> goes back to <path>; the memory database
  is a pg_dump custom-format file (pg_restore -d hindsight ...).
"""


def export() -> int:
    if not (REPO / "config").exists():
        print("there is no backup yet", file=sys.stderr)
        return 1
    with run_lock(0) as got:   # no run may add or prune packs while the repository is read
        if not got:
            print("a backup is running", file=sys.stderr)
            return EX_BUSY
        name = f"parley-backup-{datetime.now(tz()).strftime('%Y-%m-%d')}"
        latest = iso(load_status().get("last_success_at")) or "unknown"
        out = sys.stdout.buffer
        with tarfile.open(fileobj=out, mode="w|") as tar:
            data = README.format(date=datetime.now(tz()).strftime("%Y-%m-%d %H:%M %Z"), latest=latest, name=name).encode()
            info = tarfile.TarInfo(f"{name}/README.txt")
            info.size, info.mtime, info.mode = len(data), int(now()), 0o644
            import io
            tar.addfile(info, io.BytesIO(data))
            tar.add(str(REPO), arcname=f"{name}/repo")
        out.flush()
    return 0


# ── restore (parley-box-restore) ────────────────────────────────────────

def _as_hermes(cmd: List[str]) -> List[str]:
    if os.geteuid() == 0 and os.path.exists("/command/s6-setuidgid"):
        return ["/command/s6-setuidgid", "hermes"] + cmd
    return cmd


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def restore_postgres(target: Path, dump: Path) -> None:
    pgdata = target / "memory" / "postgres"
    pwfile = target / "memory" / "db-password"
    if not pwfile.exists():
        raise BackupError("memory/db-password is missing from the snapshot")
    if pgdata.exists() and any(pgdata.iterdir()):
        raise BackupError(f"{pgdata} is not empty")
    pgdata.mkdir(parents=True, exist_ok=True)
    os.chmod(pgdata, 0o700)
    _chown_tree(target / "memory")
    log("memory database: creating a fresh cluster")
    subprocess.run(_as_hermes([str(PGBIN / "initdb"), "-D", str(pgdata), "-U", "hindsight", f"--pwfile={pwfile}",
                               "--auth=scram-sha-256", "-E", "UTF8", "--no-locale", "--text-search-config=english"]),
                   check=True, stdout=subprocess.DEVNULL)
    port = str(_free_port())
    pglog = open(dump.parent / "restore-postgres.log", "w")
    server = subprocess.Popen(_as_hermes([str(PGBIN / "postgres"), "-D", str(pgdata), "-c", "listen_addresses=127.0.0.1",
                                          "-c", f"port={port}", "-c", "unix_socket_directories=",
                                          "-c", "dynamic_shared_memory_type=mmap"]),
                              stdout=pglog, stderr=subprocess.STDOUT)
    env = {**os.environ, "PGPASSWORD": pwfile.read_text().strip()}
    try:
        for _ in range(60):
            if subprocess.run([str(PGBIN / "pg_isready"), "-q", "-h", "127.0.0.1", "-p", port]).returncode == 0:
                break
            time.sleep(1)
        else:
            pglog.flush()
            raise BackupError("the temporary database server did not start: "
                              + (dump.parent / "restore-postgres.log").read_text()[-400:])
        conn = ["-h", "127.0.0.1", "-p", port, "-U", "hindsight"]
        subprocess.run([str(PGBIN / "psql"), *conn, "-d", "postgres", "-q", "-c", "CREATE DATABASE hindsight"],
                       env=env, check=True)
        log("memory database: loading the dump (pg_restore)")
        proc = subprocess.run([str(PGBIN / "pg_restore"), *conn, "-d", "hindsight", "--exit-on-error", str(dump)],
                              env=env, capture_output=True, text=True)
        if proc.returncode != 0:
            raise BackupError("pg_restore failed: " + proc.stderr.strip()[:500])
        count = subprocess.run([str(PGBIN / "psql"), *conn, "-d", "hindsight", "-tAc",
                                "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'"],
                               env=env, capture_output=True, text=True)
        log(f"memory database: restored ({count.stdout.strip()} tables)")
        # The vectors' model (the marker table a model change writes) against the choice
        # file restored with them: they must agree, or memory would embed new text in a
        # different space than the bank (review finding 5).
        marker = subprocess.run([str(PGBIN / "psql"), *conn, "-d", "hindsight", "-tAc",
                                 "SELECT CASE WHEN to_regclass('public.parley_box_embedding') IS NULL THEN '' "
                                 "ELSE (SELECT spec_key FROM public.parley_box_embedding WHERE id = 1) END"],
                                env=env, capture_output=True, text=True).stdout.strip()
        choice = read_json(target / "memory" / "embedding.json", {}) or {}
        active = ((choice.get("active") or {}) if isinstance(choice, dict) else {}).get("key") or "cpu|BAAI/bge-small-en-v1.5|384"
        if marker and marker != active:
            # memory/embeddings.py `env` reconciles this at the box's start (it adopts the
            # job's target or previous model when one matches the marker); say so here.
            log(f"WARNING: the memory database's vectors are from {marker!r} but the restored embedding "
                f"choice is {active!r}; the box reconciles them when memory starts, or Settings › Agent › "
                "Memory offers a re-index")
    finally:
        server.send_signal(signal.SIGINT)
        try:
            server.wait(timeout=60)
        except subprocess.TimeoutExpired:
            server.kill()
        pglog.close()


def _chown_tree(path: Path) -> None:
    if os.geteuid() != 0:
        return
    try:
        pw = pwd.getpwnam("hermes")
    except KeyError:
        return
    for root, dirs, files in os.walk(path):
        for name in [root] + [os.path.join(root, n) for n in dirs + files]:
            with contextlib.suppress(OSError):
                os.lchown(name, pw.pw_uid, pw.pw_gid)


def restore(args: argparse.Namespace) -> int:
    target = Path(args.target)
    key = args.key or os.environ.get("PARLEY_RECOVERY_KEY") or ""
    if args.key_file:
        key = Path(args.key_file).read_text()
    if not key and sys.stdin.isatty():
        import getpass
        key = getpass.getpass("Recovery key: ")
    if not key and (target / "box-backup" / "recovery-key").exists() and not args.from_:
        key = (target / "box-backup" / "recovery-key").read_text()
    if not key.strip():
        print("parley-box-restore: the recovery key is needed (--key-file FILE, PARLEY_RECOVERY_KEY, or type it)", file=sys.stderr)
        return 2
    tmpdir = Path(tempfile.mkdtemp(prefix="parley-restore-"))
    os.chmod(tmpdir, 0o700)
    keyfile = tmpdir / "key"
    keyfile.write_text(normalise_key(key) + "\n")
    os.chmod(keyfile, 0o600)
    try:
        repo = args.from_ or str(REPO)
        if repo.endswith(".tar") and os.path.isfile(repo):
            log(f"unpacking {repo}")
            with tarfile.open(repo) as tar:
                tar.extractall(tmpdir / "unpacked", filter="data")
            found = list((tmpdir / "unpacked").glob("*/repo/config"))
            if not found:
                raise BackupError(f"{repo} does not contain a Parley backup (no */repo/config)")
            repo = str(found[0].parent)
        env: Dict[str, str] = {}
        for k in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION"):
            if os.environ.get(k):
                env[k] = os.environ[k]
        # restic's cache goes to the scratch directory: nothing may land in the target first.
        env["RESTIC_CACHE_DIR"] = str(tmpdir / "cache")
        proc = restic(["snapshots", "--json", "--no-lock"], repo=repo, env=env, password_file=keyfile, low_priority=False)
        if proc.returncode == 12:
            raise BackupError("the recovery key does not open this backup")
        if proc.returncode != 0:
            raise BackupError(restic_error(proc, env))
        snaps = json.loads(proc.stdout or "[]")
        if args.list:
            for s in snaps:
                print(f"{s['short_id']}  {s['time'][:19]}  {', '.join(s.get('tags') or [])}")
            return 0
        if not snaps:
            raise BackupError("the repository has no snapshots")
        want = args.snapshot
        if want == "latest":
            # The newest COMPLETE snapshot (review finding 1): one taken while memory
            # was down has no memory in it, and must not quietly win over yesterday's.
            snap = None
            skipped = []
            for s in reversed(snaps):
                if snapshot_complete(s, repo, env, keyfile):
                    snap = s
                    break
                skipped.append(s)
                if args.allow_incomplete:
                    snap = s
                    break
            if snap is None:
                raise BackupError("every snapshot here is incomplete (a database could not be copied when it was "
                                  "taken); name one from --list and add --allow-incomplete to restore it anyway")
            for s in skipped:
                if s is not snap:
                    log(f"skipping incomplete snapshot {s['short_id']} from {s['time'][:19]}")
        else:
            snap = next((s for s in snaps if s["id"].startswith(want) or s["short_id"] == want), None)
            if not snap:
                raise BackupError(f"no snapshot {want!r} (use --list)")
            if not snapshot_complete(snap, repo, env, keyfile) and not args.allow_incomplete:
                raise BackupError(f"snapshot {snap['short_id']} is incomplete (a database could not be copied when it "
                                  "was taken; memory may be missing). Restore it anyway with --allow-incomplete")
        src_home = (snap.get("paths") or [str(HOME)])[0]
        log(f"snapshot {snap['short_id']} from {snap['time'][:19]} ({src_home})")
        # Validate the manifest BEFORE anything in the target moves.
        mproc = restic(["dump", "--no-lock", snap["id"], f"{src_home.rstrip('/')}/{MANIFEST_REL}"], repo=repo, env=env,
                       password_file=keyfile, low_priority=False)
        try:
            pre_manifest = json.loads(mproc.stdout) if mproc.returncode == 0 else None
        except ValueError:
            pre_manifest = None
        if not isinstance(pre_manifest, dict):
            raise BackupError("the snapshot has no box-backup/dumps/MANIFEST.json — not a Parley box snapshot?")
        if pre_manifest.get("missing"):
            log("this snapshot is incomplete: " + "; ".join(pre_manifest["missing"])[:400])

        # Target: an empty data volume, or --in-place (the current data moves aside first).
        if Path("/run/service/main-hermes").exists() and not args.allow_running:
            raise BackupError("the box is running; restore from a stopped box (distributions/hermes-box/README.md, Backups > Restore)")
        target.mkdir(parents=True, exist_ok=True)
        # An "empty" volume still has the image's home skeleton (dotfiles of the hermes user).
        present = [p for p in target.iterdir() if p.name not in ("lost+found", ".bashrc", ".profile", ".bash_logout")]
        aside = None
        if present:
            if not args.in_place:
                raise BackupError(f"{target} is not empty (use an empty volume, or --in-place to move the current data aside)")
            aside = target / "box-backup" / f"before-restore-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
            aside.mkdir(parents=True)
            for p in present:
                if p.name != "box-backup":
                    os.rename(p, aside / p.name)
            for name in ("recovery-key", "recovery-key.saved", "destinations.json", "dumps", "state"):
                if (target / "box-backup" / name).exists():
                    os.rename(target / "box-backup" / name, aside / f"box-backup.{name}")
            log(f"current data moved to {aside}")
        log(f"restoring files into {target}")
        # --no-lock: the source may be read-only (a mounted download, a read-only bucket key).
        r = restic(["restore", "--no-lock", f"{snap['id']}:{src_home}", "--target", str(target)], repo=repo, env=env,
                   password_file=keyfile, low_priority=False)
        if r.returncode != 0:
            raise BackupError("restic restore failed: " + restic_error(r, env))
        dumps = target / "box-backup" / "dumps"
        manifest = read_json(dumps / "MANIFEST.json", None)
        if not isinstance(manifest, dict):
            raise BackupError("the snapshot has no box-backup/dumps/MANIFEST.json — not a Parley box snapshot?")
        for rel in manifest.get("sqlite") or []:
            dst = target / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            for suffix in ("-wal", "-shm", "-journal"):
                with contextlib.suppress(FileNotFoundError):
                    Path(str(dst) + suffix).unlink()
            shutil.copy2(dumps / "sqlite" / rel, dst)
            log(f"database {rel}: put back")
        # The embedding choice that goes with the dumped vectors (review finding 5): the
        # raw copies in the snapshot may be newer than the dump.
        for name in manifest.get("memory_config") or []:
            if name in MEMORY_CONFIG_FILES and (dumps / "memory-config" / name).is_file():
                shutil.copy2(dumps / "memory-config" / name, target / "memory" / name)
                log(f"memory/{name}: put back as it was at the dump")
        if manifest.get("format", 1) >= 2 and manifest.get("postgres") and not manifest.get("memory_config"):
            for name in MEMORY_CONFIG_FILES:            # none existed at the dump: the defaults then
                with contextlib.suppress(FileNotFoundError):
                    (target / "memory" / name).unlink()
        pg = manifest.get("postgres") or {}
        if pg.get("method") == "pg_dump":
            restore_postgres(target, dumps / pg["file"])
        elif manifest.get("postgres_expected") and not args.allow_incomplete:
            raise BackupError("the snapshot has no copy of the memory database")
        shutil.rmtree(dumps, ignore_errors=True)
        write_json(target / "box-backup" / "restored-from.json",
                   {"snapshot": snap["id"], "snapshot_time": snap["time"], "restored_at": iso(now()),
                    "repository": _scrub(repo, env), "moved_aside": str(aside) if aside else None})
        _chown_tree(target)
        log(f"done: snapshot {snap['short_id']} restored into {target}. Start the box.")
        return 0
    except BackupError as e:
        print(f"parley-box-restore: {e}", file=sys.stderr)
        return 1
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def selftest() -> int:
    """Build-time check: the fixed SQLite copies a live WAL database, restic runs."""
    lib = _SQLite()
    with tempfile.TemporaryDirectory() as d:
        import sqlite3
        src = Path(d) / "live.db"
        con = sqlite3.connect(src)
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("CREATE TABLE t (x)")
        con.executemany("INSERT INTO t VALUES (?)", [(i,) for i in range(1000)])
        con.commit()                      # left open, WAL not checkpointed: a live database
        lib.copy(src, Path(d) / "copy.db")
        n = sqlite3.connect(Path(d) / "copy.db").execute("SELECT count(*) FROM t").fetchone()[0]
        con.close()
        assert n == 1000, n
    ver = subprocess.run([RESTIC, "version"], capture_output=True, text=True, check=True).stdout.strip()
    print(f"backup selftest ok: SQLite {lib.version} ({SQLITE_LIB}), {ver}")
    return 0


# ── CLI ─────────────────────────────────────────────────────────────────

def main(argv: List[str]) -> int:
    p = argparse.ArgumentParser(prog="parley-box-backup", description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("status")
    s.add_argument("--json", action="store_true")
    r = sub.add_parser("run")
    r.add_argument("--reason", default="manual")
    r.add_argument("--detach", action="store_true")
    sub.add_parser("watch")
    sub.add_parser("selftest")
    h = sub.add_parser("health")
    h.add_argument("--no-alert", action="store_true")
    sub.add_parser("export")
    k = sub.add_parser("key")
    k.add_argument("action", choices=["init", "show", "ack"])
    sub.add_parser("dest-add")
    dr = sub.add_parser("dest-remove")
    dr.add_argument("id")
    rs = sub.add_parser("restore", description="Restore a snapshot into an empty data volume (or --in-place).")
    rs.add_argument("snapshot", nargs="?", default="latest")
    rs.add_argument("--from", dest="from_", help="repository: a directory, s3:https://host/bucket/folder, or a downloaded .tar "
                                                 "(default: the box's own, $HOME/box-backup/repo)")
    rs.add_argument("--target", default=str(HOME))
    rs.add_argument("--key-file")
    rs.add_argument("--key", help=argparse.SUPPRESS)
    rs.add_argument("--list", action="store_true", help="list the snapshots and stop")
    rs.add_argument("--in-place", action="store_true", help="move the current data aside into box-backup/before-restore-*")
    rs.add_argument("--allow-running", action="store_true", help=argparse.SUPPRESS)
    rs.add_argument("--allow-incomplete", action="store_true",
                    help="restore a snapshot taken while a database could not be copied (memory may be missing)")
    a = p.parse_args(argv)

    try:
        if a.cmd == "status":
            out = status()
            print(json.dumps(out) if a.json else json.dumps(out, indent=2))
            return 0
        if a.cmd == "run":
            if a.detach:
                if lock_held():
                    print(json.dumps({"ok": False, "busy": True}))
                    return 0
                detach(["run", "--reason", a.reason])
                print(json.dumps({"ok": True, "started": True}))
                return 0
            res = run_backup(a.reason, 0 if a.reason == "manual" else LOCK_WAIT_S)
            print(json.dumps(res))
            return 0 if res.get("ok") else (EX_BUSY if res.get("busy") else 1)
        if a.cmd == "selftest":
            return selftest()
        if a.cmd == "watch":
            watch()
            return 0
        if a.cmd == "health":
            worst, report = health(alert=not a.no_alert)
            print(report, end="")
            return {"OK": 0, "WARN": 1, "FAIL": 2}[worst]
        if a.cmd == "export":
            return export()
        if a.cmd == "key":
            if a.action == "init":
                made = key_init()
                print("made" if made else "exists")
            elif a.action == "show":
                if not KEY_FILE.exists():
                    raise BackupError("no recovery key yet")
                print(json.dumps({"key": KEY_FILE.read_text().strip()}))
            else:
                write_json(KEY_SAVED, {"at": iso(now())})
                health(alert=False)
                print(json.dumps({"ok": True, **key_info()}))
            return 0
        if a.cmd == "dest-add":
            body = json.loads(sys.stdin.read() or "{}")
            print(json.dumps(dest_add(body if isinstance(body, dict) else {})))
            return 0
        if a.cmd == "dest-remove":
            print(json.dumps(dest_remove(a.id)))
            return 0
        if a.cmd == "restore":
            return restore(a)
    except BackupError as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        return 3
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
