"""Unit tests for the box's backup tool (docker/rootfs/opt/parley-box/backup/backup.py).

Stdlib only, so they run with the box's own interpreter and its fixed SQLite:

  docker run --rm -v "$PWD/docker/test:/t:ro" --entrypoint /opt/hermes/.venv/bin/python <image> \
      -m unittest discover -s /t -p 'test_backup.py' -v

On another machine: PARLEY_SQLITE_LIB=<a libsqlite3 >= 3.51.3> python3 -m unittest docker/test/test_backup.py
(the SQLite tests skip when no fixed library is available).
"""
import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = Path(os.environ.get("PARLEY_BACKUP_TOOL_PATH") or "/opt/parley-box/backup/backup.py")
if not TOOL.exists():
    TOOL = HERE.parent / "rootfs" / "opt" / "parley-box" / "backup" / "backup.py"


def load(home: Path):
    os.environ["HERMES_HOME"] = str(home)
    os.environ.pop("PARLEY_BACKUP_DIR", None)
    os.environ["PARLEY_HEALTH_STATE_DIR"] = str(home / "logs" / "health")
    spec = importlib.util.spec_from_file_location(f"backup_{id(home)}", TOOL)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def fixed_sqlite_available(mod) -> bool:
    try:
        mod._SQLite()
        return True
    except Exception:
        return False


class BackupToolTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.b = load(self.home)

    def tearDown(self):
        self.tmp.cleanup()

    def test_recovery_key_shape_and_normalisation(self):
        k = self.b.make_key()
        self.assertRegex(k, r"^([0-9A-HJKMNP-TV-Z]{5}-){5}[0-9A-HJKMNP-TV-Z]{5}$")
        typed = k.lower().replace("-", " ")
        self.assertEqual(self.b.normalise_key(typed), k)
        self.assertEqual(self.b.normalise_key("not one of ours"), "not one of ours")
        self.assertTrue(self.b.key_init())
        self.assertFalse(self.b.key_init(), "made once")
        self.assertEqual(oct((self.home / "box-backup" / "recovery-key").stat().st_mode & 0o777), "0o600")

    def test_find_sqlite_skips_sidecars_excluded_dirs_and_links(self):
        def db(p):
            p.parent.mkdir(parents=True, exist_ok=True)
            con = sqlite3.connect(p)
            con.execute("CREATE TABLE t (x)")
            con.execute("INSERT INTO t VALUES (randomblob(2000))")
            con.commit()
            con.close()
        db(self.home / "state.db")
        db(self.home / ".hermes" / "parley.db")
        db(self.home / "installs" / "x" / "cache.db")         # excluded: rebuilt
        db(self.home / "memory" / "postgres" / "odd.db")      # excluded: pg_dump
        db(self.home / "box-backup" / "dumps" / "sqlite" / "state.db")
        (self.home / "state.db-wal").write_bytes(b"SQLite format 3\x00" + b"\0" * 600)
        (self.home / "notes.txt").write_text("SQLite format 3 is mentioned here\n" * 50)
        (self.home / "linked.db").symlink_to(self.home / "state.db")
        found = sorted(os.path.relpath(p, self.home) for p in self.b.find_sqlite())
        self.assertEqual(found, [".hermes/parley.db", "state.db"])

    def test_sqlite_copy_of_a_live_wal_database(self):
        if not fixed_sqlite_available(self.b):
            self.skipTest("no SQLite >= 3.51.3 library here (PARLEY_SQLITE_LIB)")
        src = self.home / "state.db"
        con = sqlite3.connect(src)
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("CREATE TABLE m (id INTEGER PRIMARY KEY, body TEXT)")
        con.executemany("INSERT INTO m (body) VALUES (?)", [(f"message {i}",) for i in range(500)])
        con.commit()                                   # stays in the WAL: the writer is still open
        self.assertGreater((self.home / "state.db-wal").stat().st_size, 0)
        dst = self.home / "copy" / "state.db"
        self.b._SQLite().copy(src, dst)
        self.assertFalse(Path(str(dst) + "-wal").exists(), "the copy is one self-contained file")
        con.execute("INSERT INTO m (body) VALUES ('after the copy')")
        con.commit()
        con.close()
        n = sqlite3.connect(dst).execute("SELECT count(*) FROM m").fetchone()[0]
        self.assertEqual(n, 500, "the copy is the point in time it was taken, WAL content included")

    def test_refuses_an_sqlite_older_than_the_wal_reset_fix(self):
        if not fixed_sqlite_available(self.b):
            self.skipTest("no SQLite library to load here (PARLEY_SQLITE_LIB)")
        orig = self.b.SQLITE_MIN_VERSION
        try:
            self.b.SQLITE_MIN_VERSION = 99_000_000
            with self.assertRaisesRegex(self.b.BackupError, "WAL-reset"):
                self.b._SQLite()
        finally:
            self.b.SQLITE_MIN_VERSION = orig

    def _status(self, **st):
        self.b.save_status(st)
        return {(lv, rid) for lv, rid, _ in self.b.health_lines(self.b.load_status())}

    def test_health_26_hour_rule_and_destinations(self):
        self.b.key_init()
        now = time.time()
        self.assertIn(("OK", "last-backup"), self._status(last_success_at=now - 3600))
        self.assertIn(("FAIL", "last-backup"), self._status(last_success_at=now - 27 * 3600))
        self.assertIn(("OK", "last-backup"), self._status(), "a new box: the first backup is still to come")
        self.assertIn(("FAIL", "last-backup"), self._status(last_run={"ok": False, "error": "x", "finished_at": now}),
                      "never succeeded and the first run failed")
        self.b.save_dests([{"id": "abc123", "kind": "s3", "endpoint": "https://s3.example.com", "bucket": "b",
                            "access_key_id": "AKIA", "secret_access_key": "s3cr3t-value"}])
        lines = self._status(last_success_at=now - 60, destinations={"abc123": {"ok": False, "error": "denied", "last_copy_at": now}})
        self.assertIn(("FAIL", "destination"), lines)
        self.assertIn(("WARN", "recovery-key"), lines)
        worst, report = self.b.health(alert=False)
        self.assertEqual(worst, "FAIL")
        self.assertNotIn("s3cr3t-value", report)
        self.assertTrue((self.home / "logs" / "health" / "backup.last-run").read_text().endswith("FAIL\n"))

    def test_status_never_carries_a_secret(self):
        self.b.key_init()
        key = (self.home / "box-backup" / "recovery-key").read_text().strip()
        self.b.save_dests([{"id": "abc123", "kind": "s3", "endpoint": "https://s3.example.com", "bucket": "b",
                            "access_key_id": "AKIAEXAMPLE", "secret_access_key": "s3cr3t-value", "added_at": "x"}])
        text = json.dumps(self.b.status())
        for secret in (key, "AKIAEXAMPLE", "s3cr3t-value"):
            self.assertNotIn(secret, text)
        self.assertIn("b on s3.example.com", text)
        self.assertEqual(oct((self.home / "box-backup" / "destinations.json").stat().st_mode & 0o777), "0o600")
        self.assertEqual(self.b._scrub(f"error near {key} and s3cr3t-value"), "error near *** and ***")

    def test_s3_fields_are_checked(self):
        with self.assertRaises(self.b.BackupError):
            self.b._clean_s3({"endpoint": "https://s3.example.com", "bucket": "B@D", "access_key_id": "a", "secret_access_key": "b"})
        d = self.b._clean_s3({"endpoint": "s3.example.com/", "bucket": "my-bucket", "prefix": "/box/",
                              "access_key_id": "a", "secret_access_key": "b"})
        self.assertEqual(self.b.dest_repo(d), "s3:https://s3.example.com/my-bucket/box")

    def test_schedule_runs_each_nightly_slot_once(self):
        os.environ["TZ"] = "UTC"
        st = {}
        local = datetime.now(self.b.tz())
        slot = self.b._slot(local)
        due = self.b.due_slot(st)
        self.assertEqual(due, slot.isoformat() if local >= slot else None)
        st["last_slot"] = slot.isoformat()
        self.assertIsNone(self.b.due_slot(st))
        nxt = self.b.next_run_at(st)
        self.assertEqual(nxt, self.b._slot(local + timedelta(days=1)))


if __name__ == "__main__":
    unittest.main(verbosity=2)
