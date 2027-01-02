"""Tests for the step that settles which user the box runs as and who owns its data
(distributions/hermes-box/rootfs/opt/parley-box/owner.sh; README, "Run the box as your own user").

The decisions (`owner.sh plan`) are tested anywhere. Re-owning files needs root, so those
tests run as root only — in a throwaway container, with no network:

  python3 -m unittest distributions/hermes-box/test/test_owner.py -v

  docker run --rm --network none --user 0 -v "$PWD/distributions/hermes-box/test:/t:ro" \
      --entrypoint /opt/hermes/.venv/bin/python <image> -m unittest discover -s /t -p 'test_owner.py' -v
"""
import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOTFS = HERE.parent / "rootfs"
TOOL = Path(os.environ.get("PARLEY_OWNER_PATH") or "/opt/parley-box/owner.sh")
if not TOOL.exists():
    TOOL = ROOTFS / "opt" / "parley-box" / "owner.sh"
ENTRYPOINT = Path("/opt/parley-box/entrypoint.sh")
BACKUP = Path("/opt/parley-box/backup/backup.py")
if not BACKUP.exists():
    BACKUP = ROOTFS / "opt" / "parley-box" / "backup" / "backup.py"

# The "image's user" of these tests: ids no real account on the test machine has.
BUILD = (4242, 4243)
OWNER = (1000, 1001)
OTHER = (777, 778)
ROOT = os.geteuid() == 0


class Box(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.top = Path(self._tmp.name)
        self.home = self.top / "data"
        self.home.mkdir()
        self.app = self.top / "app"
        self.app.mkdir()
        self.build_file = self.top / "build-owner"
        self.build_file.write_text("%d:%d\n" % BUILD)
        self.marker = self.home / ".parley-box-owner"

    def run_tool(self, mode, **env):
        full = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HERMES_HOME": str(self.home),
                "PARLEY_BOX_BUILD_OWNER_FILE": str(self.build_file), "PARLEY_BOX_APP_TREES": str(self.app)}
        full.update(env)
        return subprocess.run(["sh", str(TOOL), mode], env=full, capture_output=True, text=True, timeout=60)

    def plan(self, **env):
        r = self.run_tool("plan", **env)
        self.assertEqual(r.returncode, 0, r.stderr)
        return dict(kv.split("=", 1) for kv in r.stdout.split())


class WhichUser(Box):
    def test_default_is_the_images_user_and_nothing_to_do(self):
        self.assertEqual(self.plan(), {"want": "4242:4243", "have": "4242:4243", "action": "none"})

    def test_the_ids_from_box_env_are_used(self):
        p = self.plan(HERMES_UID="1000", HERMES_GID="1001")
        self.assertEqual((p["want"], p["action"]), ("1000:1001", "migrate"))

    def test_one_id_alone_changes_only_that_id(self):
        self.assertEqual(self.plan(HERMES_UID="1000")["want"], "1000:4243")
        self.assertEqual(self.plan(HERMES_GID="1001")["want"], "4242:1001")

    def test_puid_pgid_are_aliases_and_the_hermes_names_win(self):
        self.assertEqual(self.plan(PUID="99", PGID="100")["want"], "99:100")
        self.assertEqual(self.plan(PUID="99", PGID="100", HERMES_UID="1000", HERMES_GID="1001")["want"], "1000:1001")

    def test_an_empty_setting_is_no_setting(self):
        self.assertEqual(self.plan(HERMES_UID="", HERMES_GID="")["want"], "4242:4243")

    def test_asking_for_the_images_own_ids_is_the_default(self):
        self.assertEqual(self.plan(HERMES_UID="4242", HERMES_GID="4243")["action"], "none")


class Refusals(Box):
    BAD = ["0", "00", "01000", "-1", "abc", "1000x", "1 000", "65535", "100000", "1000:1000"]

    def test_ids_the_box_must_not_run_as_are_refused_before_anything_changes(self):
        (self.home / "f").write_text("x")
        before = os.lstat(self.home / "f")
        for name in ("HERMES_UID", "HERMES_GID", "PUID", "PGID"):
            for bad in self.BAD:
                for mode in ("plan", "apply"):
                    with self.subTest(name=name, value=bad, mode=mode):
                        r = self.run_tool(mode, **{name: bad})
                        self.assertEqual(r.returncode, 64, r.stdout + r.stderr)
                        self.assertIn("REFUSED", r.stderr)
                        self.assertIn("never 0", r.stderr)
                        self.assertEqual(r.stdout, "")
        after = os.lstat(self.home / "f")
        self.assertEqual((before.st_uid, before.st_gid), (after.st_uid, after.st_gid))
        self.assertFalse(self.marker.exists())

    def test_root_is_refused_even_when_the_other_id_is_fine(self):
        self.assertEqual(self.run_tool("apply", HERMES_UID="0", HERMES_GID="1000").returncode, 64)
        self.assertEqual(self.run_tool("apply", HERMES_UID="1000", HERMES_GID="0").returncode, 64)

    def test_an_image_without_its_user_record_is_refused(self):
        self.build_file.write_text("hermes\n")
        self.assertEqual(self.run_tool("plan").returncode, 64)

    @unittest.skipUnless(ENTRYPOINT.exists(), "needs the box image (its entry point)")
    def test_the_entry_point_stops_on_a_refusal(self):
        r = subprocess.run([str(ENTRYPOINT), "true"], env={"PATH": os.environ["PATH"], "HERMES_UID": "0"},
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 64, r.stdout + r.stderr)
        self.assertIn("Nothing was started", r.stderr)


class TheRecord(Box):
    def test_a_record_of_the_wanted_user_means_nothing_to_do(self):
        self.marker.write_text("1000:1001\n")
        self.assertEqual(self.plan(HERMES_UID="1000", HERMES_GID="1001"),
                         {"want": "1000:1001", "have": "1000:1001", "action": "none"})

    def test_a_record_of_another_user_means_migrate_also_back_to_the_default(self):
        self.marker.write_text("1000:1001\n")
        self.assertEqual(self.plan(HERMES_UID="2000", HERMES_GID="2000")["action"], "migrate")
        self.assertEqual(self.plan(), {"want": "4242:4243", "have": "1000:1001", "action": "migrate"})

    def test_a_record_that_is_not_two_ids_is_ignored(self):
        for junk in ("", "1000", "0:0", "1000:", ":1000", "1000:1001:5", "a:b", "1000:1001 extra"):
            with self.subTest(junk=junk):
                self.marker.write_text(junk)
                self.assertEqual(self.plan()["have"], "4242:4243")

    def test_a_symlinked_record_is_not_read(self):
        real = self.top / "elsewhere"
        real.write_text("1000:1001\n")
        self.marker.symlink_to(real)
        self.assertEqual(self.plan()["have"], "4242:4243")

    def test_the_records_stay_out_of_backups(self):
        spec = importlib.util.spec_from_file_location("parley_box_backup_for_owner", BACKUP)
        backup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(backup)
        self.assertIn(".parley-box-owner", backup.EXCLUDES)
        self.assertIn(".hermes-uid-remap", backup.EXCLUDES)


def owner(path):
    st = os.lstat(path)
    return (st.st_uid, st.st_gid)


@unittest.skipUnless(ROOT, "re-owning files needs root (run in a throwaway container, see the module docstring)")
class Migration(Box):
    def setUp(self):
        super().setUp()
        self.outside = self.top / "outside"
        self.outside.write_text("not the box's")
        os.chown(self.outside, *BUILD)
        (self.home / "memory" / "postgres").mkdir(parents=True)
        (self.home / "memory" / "postgres" / "PG_VERSION").write_text("18\n")
        os.chmod(self.home / "memory" / "postgres", 0o700)
        (self.home / "secret").write_text("k")
        os.chmod(self.home / "secret", 0o600)
        (self.home / "link").symlink_to(self.outside)
        for root, dirs, files in os.walk(self.home):
            for n in [root] + [os.path.join(root, x) for x in dirs + files]:
                os.lchown(n, *BUILD)
        (self.home / "theirs").write_text("someone else's")
        os.chown(self.home / "theirs", *OTHER)
        (self.home / "group-only").write_text("g")
        os.chown(self.home / "group-only", OTHER[0], BUILD[1])
        (self.app / "plugin.py").write_text("p")
        os.chown(self.app / "plugin.py", *BUILD)
        os.chown(self.app, *BUILD)
        self.env = {"HERMES_UID": str(OWNER[0]), "HERMES_GID": str(OWNER[1])}

    def apply(self, **env):
        r = self.run_tool("apply", **env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout

    def test_the_old_users_files_go_to_the_new_user_once(self):
        out = self.apply(**self.env)
        self.assertIn("belongs to 4242:4243 and the box now runs as 1000:1001", out)
        self.assertRegex(out, r"done: 7 files re-owned in \d+ s; 2 files of other users left as they are")
        for rel in (".", "memory", "memory/postgres", "memory/postgres/PG_VERSION", "secret", "link"):
            self.assertEqual(owner(self.home / rel), OWNER, rel)
        self.assertEqual(os.stat(self.home / "memory" / "postgres").st_mode & 0o7777, 0o700)
        self.assertEqual(os.stat(self.home / "secret").st_mode & 0o7777, 0o600)
        self.assertEqual(owner(self.home / "theirs"), OTHER)                       # not the box's: untouched
        self.assertEqual(owner(self.home / "group-only"), (OTHER[0], OWNER[1]))    # only the group was the box's
        self.assertEqual(owner(self.outside), BUILD)                               # a symlink is never followed
        self.assertEqual(self.marker.read_text(), "1000:1001\n")
        self.assertEqual(owner(self.marker), OWNER)
        self.assertEqual(owner(self.app / "plugin.py"), OWNER)                     # what the image gave its user

        # Second start: the record says it is done, so nothing is looked at again.
        (self.home / "later").write_text("x")
        os.chown(self.home / "later", *BUILD)
        self.assertEqual(self.apply(**self.env), "")
        self.assertEqual(owner(self.home / "later"), BUILD)

    def test_the_default_user_touches_nothing_and_leaves_no_record(self):
        self.assertEqual(self.apply(), "")
        self.assertEqual(owner(self.home / "secret"), BUILD)
        self.assertEqual(owner(self.app / "plugin.py"), BUILD)
        self.assertFalse(self.marker.exists())

    def test_going_back_to_the_images_user_returns_the_files_and_drops_the_record(self):
        self.apply(**self.env)
        out = self.apply()
        self.assertIn("belongs to 1000:1001 and the box now runs as 4242:4243", out)
        self.assertEqual(owner(self.home / "secret"), BUILD)
        self.assertEqual(owner(self.home / "theirs"), OTHER)
        self.assertFalse(self.marker.exists())

    def test_a_planted_record_symlink_is_replaced_not_written_through(self):
        self.marker.symlink_to(self.outside)
        self.apply(**self.env)
        self.assertFalse(self.marker.is_symlink())
        self.assertEqual(self.marker.read_text(), "1000:1001\n")
        self.assertEqual(self.outside.read_text(), "not the box's")

    def test_a_fresh_empty_folder_of_the_owner_just_gets_the_record(self):
        for p in sorted(self.home.rglob("*"), reverse=True):
            p.unlink() if not p.is_dir() or p.is_symlink() else p.rmdir()
        os.chown(self.home, *OWNER)
        self.assertRegex(self.apply(**self.env), r"done: 0 files re-owned")
        self.assertEqual(self.marker.read_text(), "1000:1001\n")


if __name__ == "__main__":
    unittest.main()
