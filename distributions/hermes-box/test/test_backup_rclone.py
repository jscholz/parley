"""The rclone destination kind (Google Drive is one configuration of it) and the
off-site phase of the box's backup tool (rootfs/opt/parley-box/backup/backup.py).

Never touches a real remote: the rclone remotes here are `alias` remotes onto a
local directory (to restic an rclone remote is an rclone remote), and the token
refresh test answers rclone's OAuth refresh from a loopback server while every
other request is sent to a dead proxy.

Stdlib only. In the box image (restic and rclone at /usr/local/bin; no pytest there):

  docker run --rm --network none -e PYTHONDONTWRITEBYTECODE=1 -v "$PWD/distributions/hermes-box/test:/t:ro" -w /t \\
      --entrypoint /opt/hermes/.venv/bin/python <image> -m unittest discover -s /t -p 'test_backup*.py'

On a host, ALWAYS through pytest (conftest.py removes the push target and refuses any
connection to a port the test did not open):
  PARLEY_RESTIC=<restic> PARLEY_RCLONE=<rclone> python3 -m pytest distributions/hermes-box/test
(the tests that need the binaries skip without them).
"""
import argparse
import base64
import fcntl
import http.server
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path

from test_backup import load

RESTIC = os.environ.get("PARLEY_RESTIC") or "/usr/local/bin/restic"
RCLONE = os.environ.get("PARLEY_RCLONE") or "/usr/local/bin/rclone"
HAVE_BINARIES = os.path.exists(RESTIC) and os.path.exists(RCLONE)

TOKEN = {"access_token": "ya29.TEST-ACCESS-abcdef", "token_type": "Bearer",
         "refresh_token": "1//TEST-REFRESH-ghijkl", "expiry": "2020-01-01T00:00:00Z"}


def proc(rc=0, out="", err=""):
    return type("P", (), {"returncode": rc, "stdout": out, "stderr": err})()


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        os.environ["PARLEY_RCLONE"] = RCLONE
        os.environ["PARLEY_RESTIC"] = RESTIC
        self.b = load(self.home)
        self.detached = []
        self.b.detach = lambda argv: self.detached.append(argv)
        self.b.COPY_BACKOFF_S = [0.1, 0.1]
        self.b.COPY_TIMEOUT_S = 120          # a hung restic fails the test instead of the suite

    def tearDown(self):
        self.tmp.cleanup()

    def alias_section(self, name="gdrive"):
        drive = self.root / "drive"
        drive.mkdir(exist_ok=True)
        return f"[{name}]\ntype = alias\nremote = {drive}\n"


class PasteAndValidation(Base):
    """What the owner pastes, and what dest-add refuses before it touches anything."""

    def test_authorize_output_in_both_shapes(self):
        name, sec = self.b.parse_rclone_paste(json.dumps(TOKEN))
        self.assertIsNone(name)
        self.assertEqual((sec["type"], sec["scope"]), ("drive", "drive.file"))
        self.assertEqual(json.loads(sec["token"])["refresh_token"], TOKEN["refresh_token"])
        blob = base64.urlsafe_b64encode(json.dumps({"token": json.dumps(TOKEN)}).encode()).decode().rstrip("=")
        framed = f"Paste the following into your remote machine --->\n{blob}\n<---End paste\n"
        self.assertEqual(json.loads(self.b.parse_rclone_paste(framed)[1]["token"])["access_token"], TOKEN["access_token"])

    def test_a_config_section(self):
        name, sec = self.b.parse_rclone_paste("[mydrive]\ntype = drive\nscope = drive.file\ntoken = " + json.dumps(TOKEN))
        self.assertEqual(name, "mydrive")
        self.assertEqual(sec["type"], "drive")

    def test_refusals(self):
        for text, why in [("", "nothing"),
                          ("[a]\ntype = drive\n[b]\ntype = drive\n", "exactly one"),
                          ("[a]\nscope = drive\n", "no `type"),
                          ("[a]\ntype = sftp\nssh = sh -c 'id'\n", "runs a program"),
                          ("[a]\ntype = webdav\nbearer_token_command = id\n", "runs a program"),
                          ("# Encrypted rclone configuration File\nRCLONE_ENCRYPT_V0:\nabc", "encrypted"),
                          ('{"foo": 1}', "no access or refresh token"),
                          ("hello world", "neither")]:
            with self.subTest(why=why), self.assertRaisesRegex(self.b.BackupError, why):
                self.b.parse_rclone_paste(text)

    def test_remote_and_path_are_checked(self):
        with self.assertRaisesRegex(self.b.BackupError, "remote name"):
            self.b._clean_rclone({"remote": "bad name!", "config": json.dumps(TOKEN)})
        with self.assertRaisesRegex(self.b.BackupError, "folder on the remote"):
            self.b._clean_rclone({"remote": "gdrive", "path": "a/../b", "config": json.dumps(TOKEN)})
        d, sec = self.b._clean_rclone({"config": json.dumps(TOKEN)})
        self.assertEqual(self.b.dest_repo(d), "rclone:gdrive:parley-box-backup")

    def test_token_seam_for_the_planned_google_sign_in(self):
        d, sec = self.b._clean_rclone({"token": TOKEN, "remote": "gdrive"})
        self.assertEqual(sec["type"], "drive")
        self.assertEqual(sec["scope"], "drive.file")

    def test_no_sign_in_and_no_config_file_is_a_plain_error(self):
        if not HAVE_BINARIES:
            self.skipTest("restic/rclone not here")
        with self.assertRaisesRegex(self.b.BackupError, "no sign-in was pasted"):
            self.b.dest_add({"kind": "rclone", "remote": "gdrive"})
        self.assertEqual(self.b.load_dests(), [])

    def test_kind_unavailable_without_rclone(self):
        self.b.RCLONE = str(self.root / "no-rclone")
        kind = next(k for k in self.b.destination_kinds([]) if k["kind"] == "rclone")
        self.assertFalse(kind["available"])
        self.assertEqual([f["id"] for f in kind["fields"]], ["config", "remote", "path"])
        self.assertTrue(kind["fields"][0]["secret"] and kind["fields"][0]["multiline"])
        with self.assertRaisesRegex(self.b.BackupError, "no rclone"):
            self.b.dest_add({"kind": "rclone", "config": json.dumps(TOKEN)})

    def test_status_health_and_errors_never_carry_the_sign_in(self):
        self.b.key_init()
        self.b.write_rclone_text("[gdrive]\ntype = drive\nscope = drive.file\nclient_secret = cs-TEST-SECRET-123\n"
                                 "token = " + json.dumps(TOKEN) + "\n")
        self.b.save_dests([{"id": "abc123def456", "kind": "rclone", "remote": "gdrive", "path": "parley-box-backup",
                            "provider": "drive", "added_at": "x"}])
        self.b.update_offsite("abc123def456", {"ok": False, "last_copy_at": time.time(),
                                               "error": self.b._scrub("oauth2: refresh " + TOKEN["refresh_token"])})
        text = json.dumps(self.b.status()) + self.b.health(alert=False)[1]
        for secret in (TOKEN["refresh_token"], TOKEN["access_token"], "cs-TEST-SECRET-123"):
            self.assertNotIn(secret, text)
        self.assertIn("Google Drive (gdrive:parley-box-backup)", text)
        self.assertEqual(oct(self.b.RCLONE_CONF.stat().st_mode & 0o777), "0o600")
        self.assertEqual(oct(self.b.RCLONE_DIR.stat().st_mode & 0o777), "0o700")


class OffsitePhase(Base):
    """Retries, plain reasons, locks — with a stand-in restic."""

    def setUp(self):
        super().setUp()
        self.b.key_init()
        self.b.STATE.mkdir(parents=True, exist_ok=True)
        (self.b.REPO).mkdir(parents=True)
        (self.b.REPO / "config").write_text("x")
        self.b.write_rclone_text(self.alias_section())
        self.dest = {"id": "abc123def456", "kind": "rclone", "remote": "gdrive", "path": "parley-box-backup",
                     "provider": "drive"}
        self.b.save_dests([self.dest])
        self.b.COPY_BACKOFF_S = [0, 0]
        self.b.RCLONE = __file__ if not os.path.exists(RCLONE) else RCLONE   # rclone_available()
        if not os.access(self.b.RCLONE, os.X_OK):
            self.skipTest("no executable to stand in for rclone")

    def fake(self, copy_results):
        calls = []

        def restic(args, repo=None, env=None, **kw):
            calls.append(args[0])
            if args[0] == "copy":
                return copy_results.pop(0)
            if args[0] == "snapshots":
                return proc(0, "[{}, {}]")
            if args[0] == "stats":
                return proc(0, json.dumps({"total_size": 12345}))
            return proc(0)
        self.b.restic = restic
        return calls

    def test_transient_failures_are_retried_with_backoff(self):
        self.fake([proc(1, err="Fatal: dial tcp: lookup www.googleapis.com: i/o timeout"),
                   proc(1, err="rclone: 2026/12/31 03:31:00 ERROR : googleapi: Error 503: backendError"),
                   proc(0)])
        res = self.b.copy_to(self.dest)
        self.assertTrue(res["ok"])
        self.assertEqual(res["attempts"], 3)
        self.assertEqual((res["snapshots"], res["bytes"]), (2, 12345))
        self.assertIn("last_duration_s", res)

    def test_a_revoked_sign_in_is_not_retried_and_says_so_plainly(self):
        self.fake([proc(1, err='rclone: 2026/12/31 ERROR : oauth2: cannot fetch token: 400 Bad Request '
                               'Response: {"error": "invalid_grant", "error_description": "Token has been expired or revoked."}')])
        res = self.b.copy_to(self.dest)
        self.assertFalse(res["ok"])
        self.assertEqual(res["attempts"], 1)
        self.assertIn("did not accept the saved sign-in", res["error"])

    def test_quota_and_missing_remote_reasons(self):
        self.assertIn("full", self.b.explain_dest(self.dest, "googleapi: Error 403: The user's Drive storage quota "
                                                             "has been exceeded., storageQuotaExceeded"))
        self.b.write_rclone_text("")
        self.fake([])
        res = self.b.copy_to(self.dest)
        self.assertIn("no remote named 'gdrive'", res["error"])

    def test_the_off_site_phase_has_its_own_lock(self):
        self.fake([proc(0)])
        fd = os.open(self.b.OFFSITE_LOCK, os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            res = self.b.run_offsite("nightly")
        finally:
            os.close(fd)
        self.assertTrue(res.get("busy"), res)
        self.assertTrue(self.b.run_offsite("nightly")["ok"])
        self.assertTrue(self.b.load_offsite()[self.dest["id"]]["ok"])

    def test_a_local_run_never_overlaps_another(self):
        fd = os.open(self.b.LOCK_FILE, os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            self.assertTrue(self.b.run_backup("manual", 0).get("busy"))
        finally:
            os.close(fd)

    def test_local_maintenance_waits_while_a_copy_reads_the_repository(self):
        pruned = []
        self.b.forget_prune = lambda *a, **k: pruned.append(a)
        self.b.make_dumps = lambda progress: ({"complete": True}, [], [])
        self.b.snapshot = lambda excludes, reason, complete=True: ({"snapshot_id": "s1"}, [])
        self.fake([])
        fd = os.open(self.b.OFFSITE_LOCK, os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            res = self.b.run_backup("nightly", 0, offsite="detach")
        finally:
            os.close(fd)
        self.assertTrue(res["ok"])
        self.assertEqual(pruned, [], "no prune while the off-site lock is held")
        self.assertNotIn("last_prune_at", self.b.load_status())
        self.assertEqual(self.detached, [["offsite", "--reason", "nightly"]], "the copy runs as its own process")

    def test_a_failing_destination_never_fails_the_local_run(self):
        self.b.make_dumps = lambda progress: ({"complete": True}, [], [])
        self.b.snapshot = lambda excludes, reason, complete=True: ({"snapshot_id": "s1"}, [])
        self.b.forget_prune = lambda *a, **k: None
        self.fake([proc(1, err="Fatal: googleapi: Error 403: storageQuotaExceeded")])
        res = self.b.run_backup("nightly", 0, offsite="inline")
        self.assertTrue(res["ok"], res)
        st = self.b.load_status()
        self.assertTrue(st["last_run"]["ok"])
        self.assertTrue(st["last_success_at"])
        d = self.b.status()["destinations"][0]
        self.assertFalse(d["ok"])
        self.assertIn("full", d["error"])
        lines = {(lv, i) for lv, i, _ in self.b.health_lines(st)}
        self.assertIn(("FAIL", "destination"), lines)
        self.assertIn(("OK", "last-backup"), lines)

    def test_legacy_destination_status_moves_to_its_own_file(self):
        self.b.save_status({"destinations": {self.dest["id"]: {"ok": True, "last_ok_at": 1766246400}}})
        self.assertTrue(self.b.load_offsite()[self.dest["id"]]["ok"])
        self.b.make_dumps = lambda progress: ({"complete": True}, [], [])
        self.b.snapshot = lambda excludes, reason, complete=True: ({"snapshot_id": "s1"}, [])
        self.b.forget_prune = lambda *a, **k: None
        self.fake([])
        self.b.run_backup("nightly", 0, offsite="none")
        self.assertNotIn("destinations", self.b.load_status())
        self.assertEqual(self.b.load_offsite()[self.dest["id"]]["last_ok_at"], 1766246400)


class ConfigRewrite(Base):
    """rclone saves a refreshed token by renaming a new file over the old one."""

    def test_a_reader_never_sees_a_half_written_or_missing_config(self):
        a = self.alias_section() + "# version A\n"
        bb = self.alias_section() + "# version B " + "x" * 4000 + "\n"
        self.b.write_rclone_text(a)
        conf = self.b.RCLONE_CONF
        stop = threading.Event()

        def rclone_like_saver():
            i = 0
            while not stop.is_set():          # rclone's Save(): temp file, old -> .old, temp -> conf
                text = bb if i % 2 else a
                tmp = conf.with_name("rclone.conf" + str(1000 + i))
                tmp.write_text(text)
                os.rename(conf, str(conf) + ".old")
                time.sleep(0.0005)
                os.rename(tmp, conf)
                os.remove(str(conf) + ".old")
                i += 1
        t = threading.Thread(target=rclone_like_saver)
        t.start()
        try:
            seen = set()
            for _ in range(300):
                text = self.b.read_rclone_text()
                self.assertIn(text, (a, bb))
                seen.add(text)
        finally:
            stop.set()
            t.join()
        self.assertEqual(len(seen), 2)

    def test_the_snapshot_holds_a_copy_and_excludes_the_live_directory(self):
        self.b.write_rclone_text(self.alias_section())
        self.assertIn("box-backup/rclone", self.b.EXCLUDES)
        manifest = {}
        self.b.DUMPS.mkdir(parents=True)
        self.b._copy_rclone_conf(manifest)
        self.assertEqual(manifest["rclone_config"], "rclone/rclone.conf")
        copy = self.b.DUMPS / "rclone" / "rclone.conf"
        self.assertEqual(copy.read_text(), self.b.RCLONE_CONF.read_text())
        self.assertEqual(oct(copy.stat().st_mode & 0o777), "0o600")

    @unittest.skipUnless(os.path.exists(RCLONE), "rclone is not here")
    def test_a_real_token_refresh_is_written_back_and_kept(self):
        """rclone refreshes an expired token (answered on loopback), rewrites rclone.conf in
        place; the file stays 0600, the tool reads the new token, and the tool's next write
        (another remote added) keeps it."""
        class TokenServer(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("content-length") or 0))
                body = json.dumps({"access_token": "ya29.REFRESHED-access", "token_type": "Bearer",
                                   "refresh_token": "1//REFRESHED-refresh", "expires_in": 3600}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass
        srv = http.server.HTTPServer(("127.0.0.1", 0), TokenServer)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        # Everything but the token endpoint goes to a "proxy" this test opened, which hangs
        # up at once: no real remote, and no port on this machine the test did not open.
        sink = socket.socket()
        sink.bind(("127.0.0.1", 0))
        sink.listen(8)
        stop = threading.Event()

        def hang_up():
            sink.settimeout(0.2)
            while not stop.is_set():
                try:
                    c, _ = sink.accept()
                    c.close()
                except OSError:
                    continue
        threading.Thread(target=hang_up, daemon=True).start()
        proxy = f"http://127.0.0.1:{sink.getsockname()[1]}"
        orig_env = self.b.rclone_env
        self.b.rclone_env = lambda conf=None: {**orig_env(conf), "HTTPS_PROXY": proxy, "HTTP_PROXY": proxy,
                                               "NO_PROXY": f"127.0.0.1:{srv.server_port}"}
        try:
            self.b.write_rclone_text(
                "[gdrive]\ntype = drive\nscope = drive.file\nclient_id = test-client\nclient_secret = test-secret\n"
                f"token_url = http://127.0.0.1:{srv.server_port}/token\ntoken = {json.dumps(TOKEN)}\n")
            inode = self.b.RCLONE_CONF.stat().st_ino
            with self.assertRaises(self.b.BackupError):      # the Drive API itself is unreachable
                self.b.rclone_probe("gdrive", self.b.RCLONE_CONF)
        finally:
            srv.shutdown()
            stop.set()
            sink.close()
        self.assertNotEqual(self.b.RCLONE_CONF.stat().st_ino, inode, "rclone replaced the file (rename)")
        self.assertEqual(oct(self.b.RCLONE_CONF.stat().st_mode & 0o777), "0o600")
        tok = json.loads(self.b.read_rclone_conf().get("gdrive", "token"))
        self.assertEqual(tok["access_token"], "ya29.REFRESHED-access")
        self.assertEqual([p.name for p in self.b.RCLONE_DIR.iterdir() if p.name.startswith("rclone.conf")],
                         ["rclone.conf"], "no temp file or .old left behind")
        cp = self.b.read_rclone_conf()
        cp.add_section("other")
        cp.set("other", "type", "alias")
        cp.set("other", "remote", str(self.root))
        self.b.write_rclone_text(self.b.rclone_conf_text(cp))
        tok = json.loads(self.b.read_rclone_conf().get("gdrive", "token"))
        self.assertEqual(tok["refresh_token"], "1//REFRESHED-refresh", "the refreshed token survives our write")
        self.assertNotIn("REFRESHED", self.b._scrub("x 1//REFRESHED-refresh ya29.REFRESHED-access"))


@unittest.skipUnless(HAVE_BINARIES, "restic and rclone are not here (they are in the box image)")
class RcloneEndToEnd(Base):
    """Real restic + rclone against an rclone `alias` remote on a local directory."""

    def setUp(self):
        super().setUp()
        os.environ["HOME"] = str(self.home)
        self.b.key_init()
        self.b.STATE.mkdir(parents=True, exist_ok=True)

        class NoLib:
            version = "test"

            def copy(self, src, dst):
                raise AssertionError("no SQLite databases here")
        self.b._SQLite = NoLib
        self.b.find_sqlite = lambda home=None: []
        (self.home / "chats").mkdir()
        (self.home / "chats" / "note.txt").write_text("first\n")
        (self.home / "chats" / "blob.bin").write_bytes(os.urandom(300_000))

    def restic_json(self, repo, *args):
        p = self.b.restic(list(args) + ["--json", "--no-lock"], repo=repo,
                          env=self.b.rclone_env() if repo.startswith("rclone:") else None, low_priority=False)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout)

    def add(self, **extra):
        return self.b.dest_add({"kind": "rclone", "config": self.alias_section(), **extra})

    def test_add_copy_incremental_restore(self):
        out = self.add()
        self.assertTrue(out["ok"])
        self.assertEqual(out["note"], "ready; the first copy starts now")
        self.assertEqual(self.detached, [["run", "--reason", "destination-added"]])
        d = self.b.load_dests()[0]
        repo = self.b.dest_repo(d)
        self.assertEqual(repo, "rclone:gdrive:parley-box-backup")
        self.assertTrue((self.root / "drive" / "parley-box-backup" / "config").exists(), "repository created")
        self.assertNotIn("token", json.dumps(self.b.load_dests()), "no sign-in in destinations.json")
        # same chunker parameters as the local repository (deduplicating copies)
        self.assertEqual(self.restic_json(repo, "cat", "config")["chunker_polynomial"],
                         self.restic_json(str(self.b.REPO), "cat", "config")["chunker_polynomial"])

        # first run: local snapshot, then the off-site copy
        res = self.b.run_backup("nightly", 0, offsite="inline")
        self.assertTrue(res["ok"], res)
        s1 = self.b.load_offsite()[d["id"]]
        self.assertTrue(s1["ok"], s1)
        self.assertEqual(s1["snapshots"], 1)
        self.assertGreater(s1["bytes"], 300_000)
        self.assertTrue(s1["first_ok_at"])
        pub = self.b.status()["destinations"][0]
        self.assertEqual((pub["ok"], pub["configured"], pub["provider"]), (True, True, "alias"))

        # what the snapshot holds: the config copy in dumps/, not the live directory
        files = [json.loads(ln).get("path", "") for ln in self.b.restic(["ls", "latest", "--json", "--no-lock"],
                                                                        low_priority=False).stdout.splitlines()
                 if ln.strip().startswith("{")]
        self.assertIn(f"{self.home}/box-backup/dumps/rclone/rclone.conf", files)
        self.assertNotIn(f"{self.home}/box-backup/rclone/rclone.conf", files)

        # second run: incremental
        (self.home / "chats" / "note.txt").write_text("second\n")
        before = sum(f.stat().st_size for f in (self.root / "drive").rglob("*") if f.is_file())
        self.assertTrue(self.b.run_backup("nightly", 0, offsite="inline")["ok"])
        s2 = self.b.load_offsite()[d["id"]]
        self.assertEqual(s2["snapshots"], 2)
        added = sum(f.stat().st_size for f in (self.root / "drive").rglob("*") if f.is_file()) - before
        self.assertLess(added, 100_000, f"the second copy only added the change ({added} bytes)")

        # restore onto a "new box": a fresh sign-in file + the recovery key, into an empty dir
        fresh = self.root / "fresh-rclone.conf"
        fresh.write_text(self.alias_section())
        os.chmod(fresh, 0o400)                       # read-only: the tool works on a private copy
        target = self.root / "newbox"
        a = argparse.Namespace(target=str(target), key=None, key_file=str(self.b.KEY_FILE), from_=repo,
                               rclone_config=str(fresh), list=False, snapshot="latest", in_place=False,
                               allow_running=True, allow_incomplete=False)
        self.assertEqual(self.b.restore(a), 0)
        self.assertEqual((target / "chats" / "note.txt").read_text(), "second\n")
        self.assertEqual((target / "chats" / "blob.bin").read_bytes(), (self.home / "chats" / "blob.bin").read_bytes())
        restored_conf = target / "box-backup" / "rclone" / "rclone.conf"
        self.assertIn("[gdrive]", restored_conf.read_text())
        self.assertEqual(oct(restored_conf.stat().st_mode & 0o777), "0o600")
        self.assertEqual((target / "box-backup" / "recovery-key").read_text(), self.b.KEY_FILE.read_text())

        # without the sign-in it says what is needed; with a wrong key it says so
        a.target, a.rclone_config = str(self.root / "t2"), None
        self.assertEqual(self.b.restore(a), 1)
        wrong = self.root / "wrong-key"
        wrong.write_text("AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA\n")
        a.rclone_config, a.key_file = str(fresh), str(wrong)
        self.assertEqual(self.b.restore(a), 1)
        self.assertFalse((self.root / "t2" / "chats").exists())

    def test_re_adding_with_a_new_sign_in_replaces_it_without_a_duplicate(self):
        self.add()
        out = self.add()
        self.assertEqual(out["note"], "sign-in replaced; the next copy uses it")
        self.assertEqual(len(self.b.load_dests()), 1)
        self.assertEqual(self.detached[-1], ["offsite", "--reason", "sign-in-replaced"])
        with self.assertRaisesRegex(self.b.BackupError, "already a destination"):
            self.b.dest_add({"kind": "rclone", "remote": "gdrive"})

    def test_a_config_file_dropped_in_place_then_added_by_name(self):
        self.b.write_rclone_text(self.alias_section("mydrive"))
        rc = self.b.main(["dest-add", "--kind", "rclone", "--remote", "mydrive", "--path", "box/backups"])
        self.assertEqual(rc, 0)
        self.assertEqual(self.b.dest_repo(self.b.load_dests()[0]), "rclone:mydrive:box/backups")
        self.assertTrue((self.root / "drive" / "box" / "backups" / "config").exists())

    def test_an_unreachable_remote_is_refused_with_a_plain_reason_and_nothing_saved(self):
        bad = "[gdrive]\ntype = alias\nremote = /nonexistent/dir/that/is/not/there\n"
        self.b.write_rclone_text(self.alias_section())        # a working one already there
        before = self.b.RCLONE_CONF.read_text()
        with self.assertRaises(self.b.BackupError):
            self.b.dest_add({"kind": "rclone", "config": bad})
        self.assertEqual(self.b.load_dests(), [])
        self.assertEqual(self.b.RCLONE_CONF.read_text(), before, "a failed check leaves the live config alone")
        self.assertEqual([p.name for p in self.b.RCLONE_DIR.iterdir() if p.name.startswith(".candidate")], [])

    def test_a_failing_copy_is_reported_and_the_local_backup_stands(self):
        self.add()
        d = self.b.load_dests()[0]
        # The remote answers but its repository no longer opens (keys gone): fails at once,
        # where an unreachable one would make restic retry for many minutes.
        import shutil
        shutil.rmtree(self.root / "drive" / "parley-box-backup" / "keys")
        res = self.b.run_backup("nightly", 0, offsite="inline")
        self.assertTrue(res["ok"])
        s = self.b.load_offsite()[d["id"]]
        self.assertFalse(s["ok"])
        self.assertIn("different recovery key", s["error"])
        self.assertEqual(s["attempts"], 1, "not a transient failure: no retries")
        self.assertTrue(self.b.load_status()["last_run"]["ok"])
        self.assertEqual(self.b.health(alert=False)[0], "FAIL")


if __name__ == "__main__":
    unittest.main(verbosity=2)
