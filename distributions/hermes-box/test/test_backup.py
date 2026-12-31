"""Unit tests for the box's backup tool (distributions/hermes-box/rootfs/opt/parley-box/backup/backup.py).

Stdlib only, so they run with the box's own interpreter and its fixed SQLite:

  docker run --rm -v "$PWD/distributions/hermes-box/test:/t:ro" --entrypoint /opt/hermes/.venv/bin/python <image> \
      -m unittest discover -s /t -p 'test_backup.py' -v

On another machine: PARLEY_SQLITE_LIB=<a libsqlite3 >= 3.51.3> python3 -m unittest distributions/hermes-box/test/test_backup.py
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
    for k in ("PARLEY_PLATFORM_URL", "PARLEY_PLATFORM_PORT", "PARLEY_PLATFORM_TOKEN"):
        os.environ.pop(k, None)     # never a push to whatever listens on this machine (conftest.py)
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

    # ── review fixes (2026-12-20) ──────────────────────────────────────

    def _no_sqlite(self):
        class NoLib:
            version = "test"

            def copy(self, src, dst):
                raise AssertionError("no SQLite databases in these tests")
        self.b._SQLite = NoLib
        self.b.find_sqlite = lambda home=None: []

    def _pgdata(self):
        pg = self.home / "memory" / "postgres"
        pg.mkdir(parents=True)
        (pg / "PG_VERSION").write_text("17\n")
        (self.home / "memory" / "db-password").write_text("pw\n")

    def test_memory_down_makes_an_incomplete_snapshot(self):
        """Finding 1: the manifest says what is missing, and the snapshot is tagged so."""
        self._no_sqlite()
        self._pgdata()
        os.environ["PARLEY_BOX_MEMORY"] = "on"
        self.b.pg_running = lambda port: False
        manifest, excludes, errors = self.b.make_dumps(lambda phase: None)
        self.assertFalse(manifest["complete"])
        self.assertTrue(manifest["postgres_expected"])
        self.assertIsNone(manifest["postgres"])
        self.assertIn("not running", manifest["missing"][0])
        self.assertIn(str(self.home / "memory" / "postgres"), excludes)
        on_disk = json.loads((self.home / "box-backup" / "dumps" / "MANIFEST.json").read_text())
        self.assertFalse(on_disk["complete"])
        seen = []
        self.b.STATE.mkdir(parents=True, exist_ok=True)
        self.b.restic = lambda args, **kw: seen.append(args) or type("P", (), {
            "returncode": 0, "stdout": json.dumps({"message_type": "summary", "snapshot_id": "abc"}), "stderr": ""})()
        self.b.snapshot([], "nightly", complete=False)
        self.assertIn("incomplete", seen[-1])
        self.b.snapshot([], "nightly", complete=True)
        self.assertIn("complete", seen[-1])
        self.assertNotIn("incomplete", seen[-1])

    def test_retention_never_lets_incomplete_snapshots_push_out_complete_ones(self):
        """Finding 1: forget runs per tag; untagged (older) snapshots are tagged by their manifest first."""
        calls = []
        snaps = [{"id": "old1", "tags": ["parley-box", "nightly"], "paths": ["/opt/data"]},
                 {"id": "new1", "tags": ["parley-box", "nightly", "complete"], "paths": ["/opt/data"]}]
        manifests = {"old1": {"sqlite": [], "postgres": {"method": "pg_dump"}}}

        def fake(args, repo=None, env=None, **kw):
            calls.append(args)
            out = ""
            rc = 0
            if args[0] == "snapshots":
                out = json.dumps(snaps)
            elif args[0] == "dump":
                m = manifests.get(args[2])
                rc, out = (0, json.dumps(m)) if m and args[3].endswith("MANIFEST.json") else (1, "")
            return type("P", (), {"returncode": rc, "stdout": out, "stderr": ""})()
        self.b.restic = fake
        self.assertIsNone(self.b.forget_prune())
        self.assertEqual(calls[2][:2], ["tag", "--add"])
        self.assertEqual(calls[2][2:], ["complete", "old1"])
        forgets = [c for c in calls if c[0] == "forget"]
        self.assertEqual(forgets[0][forgets[0].index("--tag") + 1], "incomplete")
        self.assertIn("--keep-last", forgets[0])
        self.assertNotIn("--prune", forgets[0])
        self.assertEqual(forgets[1][forgets[1].index("--tag") + 1], "complete")
        self.assertIn("--keep-daily", forgets[1])
        self.assertIn("--prune", forgets[1])

    def test_an_old_snapshot_without_its_memory_dump_counts_as_incomplete(self):
        def fake(args, repo=None, env=None, **kw):
            path = args[3] if args[0] == "dump" else ""
            if path.endswith("MANIFEST.json"):
                return type("P", (), {"returncode": 0, "stdout": json.dumps({"sqlite": [], "postgres": None}), "stderr": ""})()
            if path.endswith("memory/db-password"):
                return type("P", (), {"returncode": 0, "stdout": "pw", "stderr": ""})()
            return type("P", (), {"returncode": 1, "stdout": "", "stderr": ""})()
        self.b.restic = fake
        snap = {"id": "x", "tags": ["parley-box"], "paths": ["/opt/data"]}
        self.assertFalse(self.b.snapshot_complete(snap, None, None))
        self.assertFalse(self.b.snapshot_complete({**snap, "tags": ["incomplete"]}, None, None))
        self.assertTrue(self.b.snapshot_complete({**snap, "tags": ["complete"]}, None, None))

    def test_a_dump_waits_for_a_memory_model_swap(self):
        """Finding 5: the dump and the embedding choice are taken under the swap lock."""
        import fcntl
        self._no_sqlite()
        self._pgdata()
        os.environ["PARLEY_BOX_MEMORY"] = "on"
        self.b.pg_running = lambda port: True
        self.b.SWAP_LOCK_WAIT_S = 1
        fd = os.open(self.home / "memory" / ".swap.lock", os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            manifest, _, errors = self.b.make_dumps(lambda phase: None)
        finally:
            os.close(fd)
        self.assertFalse(manifest["complete"])
        self.assertIn("switching over", errors[0])

    def test_the_embedding_choice_is_captured_with_the_database(self):
        """Finding 5: memory off and stopped: the files at rest + the choice files beside them."""
        self._no_sqlite()
        self._pgdata()
        os.environ["PARLEY_BOX_MEMORY"] = "off"
        try:
            (self.home / "memory" / "embedding.json").write_text('{"active": {"key": "server|x|m|768"}}')
            manifest, _, errors = self.b.make_dumps(lambda phase: None)
        finally:
            os.environ["PARLEY_BOX_MEMORY"] = "on"
        self.assertTrue(manifest["complete"], errors)
        self.assertEqual(manifest["memory_config"], ["embedding.json"])
        self.assertIn("server|x|m|768", (self.home / "box-backup" / "dumps" / "memory-config" / "embedding.json").read_text())

    def test_no_push_without_a_target_from_the_box(self):
        """2026-12-31: no PARLEY_PLATFORM_URL = no push, never a guessed loopback port."""
        from unittest import mock
        self.assertEqual(self.b.PLATFORM_URL, "")
        with mock.patch.object(self.b.urllib.request, "urlopen", side_effect=AssertionError("pushed")) as op:
            self.b.alert_on_transition("FAIL", "header\nFAIL last-backup — no backup\n")
        op.assert_not_called()
        self.assertFalse((self.home / "logs" / "health" / "backup.alerted").exists())

    def test_push_goes_to_the_target_the_box_gives(self):
        import http.server
        import threading
        got, auth = [], []

        class Stub(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                got.append((self.path, json.loads(self.rfile.read(int(self.headers["content-length"])))))
                auth.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *a):
                pass
        srv = http.server.HTTPServer(("127.0.0.1", 0), Stub)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            # load() clears the target; this module is loaded the way the box runs it.
            os.environ["PARLEY_PLATFORM_URL"] = f"http://127.0.0.1:{srv.server_port}"
            os.environ["PARLEY_PLATFORM_TOKEN"] = "box-token"   # the plugin refuses /v1/push/system without it
            spec = importlib.util.spec_from_file_location("backup_push", TOOL)
            b = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(b)
            (self.home / "logs" / "health").mkdir(parents=True, exist_ok=True)
            b.alert_on_transition("FAIL", "header\nFAIL last-backup — no backup\n")
            b.alert_on_transition("FAIL", "header\nFAIL last-backup — no backup\n")   # once, not twice
        finally:
            os.environ.pop("PARLEY_PLATFORM_URL", None)
            os.environ.pop("PARLEY_PLATFORM_TOKEN", None)
            srv.shutdown()
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0][0], "/v1/push/system")
        self.assertEqual(auth, ["Bearer box-token"])
        self.assertEqual((got[0][1]["title"], got[0][1]["tag"]), ("Backups are failing", "parley-backup"))

    def test_the_sandbox_refuses_ports_the_test_did_not_open(self):
        """conftest.py: the guard fires before any packet leaves (pytest runs only)."""
        if "conftest" not in sys.modules:
            self.skipTest("run under pytest (conftest.py installs the guard)")
        import socket
        with socket.socket() as s, self.assertRaisesRegex(AssertionError, "did not open"):
            s.connect(("127.0.0.1", 1))

    def test_destination_times_are_iso_strings(self):
        """Finding 13: the browser parses these with Date.parse."""
        d = {"id": "abc123", "kind": "folder"}
        out = self.b.public_dest(d, {"destinations": {"abc123": {"ok": True, "last_copy_at": 1766246400.5,
                                                               "last_ok_at": 1766246400.5}}})
        for k in ("last_copy_at", "last_ok_at"):
            self.assertIsInstance(out[k], str)
            self.assertEqual(datetime.fromisoformat(out[k]).timestamp(), 1766246400.5)
        self.assertIsNone(self.b.public_dest(d, {})["last_ok_at"])


RESTIC = os.environ.get("PARLEY_RESTIC") or "/usr/local/bin/restic"


@unittest.skipUnless(os.path.exists(RESTIC), "restic is not installed here (runs in the box image)")
class RestoreSelectionTest(unittest.TestCase):
    """Finding 1 with the real restic: `latest` restores the newest COMPLETE snapshot."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.b = load(self.home)
        self.b.key_init()
        self.b.STATE.mkdir(parents=True, exist_ok=True)
        os.environ["HOME"] = str(self.home)
        self.b.ensure_local_repo()

    def tearDown(self):
        self.tmp.cleanup()

    def _snap(self, note: str, complete: bool):
        dumps = self.home / "box-backup" / "dumps"
        dumps.mkdir(parents=True, exist_ok=True)
        (self.home / "note.txt").write_text(note)
        self.b.write_json(dumps / "MANIFEST.json", {"format": 2, "sqlite": [], "postgres": None, "memory_config": [],
                                                    "postgres_expected": not complete, "complete": complete,
                                                    "missing": [] if complete else ["memory database: down"]})
        self.b.snapshot([], "nightly", complete=complete)
        time.sleep(1.1)

    def _restore(self, target: Path, *extra: str) -> int:
        import argparse
        a = argparse.Namespace(target=str(target), key=None, key_file=str(self.b.KEY_FILE), from_=str(self.b.REPO),
                               list=False, snapshot="latest", in_place=False, allow_running=True, allow_incomplete=False)
        for e in extra:
            if e == "--allow-incomplete":
                a.allow_incomplete = True
            else:
                a.snapshot = e
        return self.b.restore(a)

    def test_latest_skips_an_incomplete_snapshot(self):
        self._snap("good", complete=True)
        self._snap("memory was down", complete=False)
        target = self.root / "t1"
        self.assertEqual(self._restore(target), 0)
        self.assertEqual((target / "note.txt").read_text(), "good")
        snaps = self.b.repo_snapshots()
        bad = next(s for s in snaps if "incomplete" in s["tags"])
        self.assertEqual(self._restore(self.root / "t2", bad["short_id"]), 1, "an incomplete one needs --allow-incomplete")
        self.assertFalse((self.root / "t2" / "note.txt").exists(), "and nothing was written")
        self.assertEqual(self._restore(self.root / "t3", bad["short_id"], "--allow-incomplete"), 0)
        self.assertEqual((self.root / "t3" / "note.txt").read_text(), "memory was down")

    def test_only_incomplete_snapshots_refuse_latest(self):
        self._snap("memory was down", complete=False)
        self.assertEqual(self._restore(self.root / "t"), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
