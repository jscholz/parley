"""Unit tests for the box's config step (distributions/hermes-box/rootfs/opt/parley-box/configure.py),
mainly what it does to platform_toolsets.parley.

Needs PyYAML (the box's interpreter has it):

  python3 -m unittest distributions/hermes-box/test/test_configure.py -v

  docker run --rm -v "$PWD/distributions/hermes-box/test:/t:ro" --entrypoint /opt/hermes/.venv/bin/python <image> \
      -m unittest discover -s /t -p 'test_configure.py' -v
"""
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
TOOL = Path(os.environ.get("PARLEY_CONFIGURE_PATH") or "/opt/parley-box/configure.py")
if not TOOL.exists():
    TOOL = HERE.parent / "rootfs" / "opt" / "parley-box" / "configure.py"

spec = importlib.util.spec_from_file_location("parley_box_configure", TOOL)
configure = importlib.util.module_from_spec(spec)
spec.loader.exec_module(configure)

# The list a migrated config carried (the toolsets a long-running agent had on its Parley row).
MIGRATED = ["browser", "camofox", "clarify", "code_execution", "computer_use", "connections", "cronjob",
            "delegation", "file", "hermes-parley", "homeassistant", "image_gen", "memory", "parley",
            "session_search", "skills", "terminal", "todo", "tts", "vision", "web", "yuanbao"]


class ConfigureRun(unittest.TestCase):
    """configure.py run as the box runs it, on a config file in a scratch home."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)
        self.cfg = self.home / "config.yaml"

    def tearDown(self):
        self._tmp.cleanup()

    def run_configure(self, config=None):
        if config is not None:
            self.cfg.write_text(yaml.safe_dump(config, sort_keys=False), encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if not k.startswith("PARLEY_BOX_")}
        env["PARLEY_BOX_MEMORY"] = "off"
        out = subprocess.run([sys.executable, str(TOOL), str(self.cfg)], env=env,
                             capture_output=True, text=True, check=True)
        return yaml.safe_load(self.cfg.read_text(encoding="utf-8")), out.stdout

    def test_fresh_config_leaves_the_parley_row_to_hermes(self):
        config, _ = self.run_configure()
        # No row = Hermes' default for the platform: the hermes-parley composite, i.e. the CLI's
        # default tools plus the plugin toolsets (parley among them).
        self.assertNotIn("parley", config.get("platform_toolsets") or {})
        self.assertIn("parley", config["plugins"]["enabled"])
        self.assertIn("/opt/parley/skills", config["skills"]["external_dirs"])
        self.assertIn("/opt/parley/backends/hermes/plugin/skills", config["skills"]["external_dirs"])

    def test_skill_dirs_are_added_once_and_other_dirs_kept(self):
        config, _ = self.run_configure({"skills": {"external_dirs": ["/srv/my-skills", "/opt/parley/skills"]}})
        self.assertEqual(config["skills"]["external_dirs"],
                         ["/srv/my-skills", "/opt/parley/skills", "/opt/parley/backends/hermes/plugin/skills"])
        again, out = self.run_configure()
        self.assertEqual(again["skills"]["external_dirs"], config["skills"]["external_dirs"])
        self.assertNotIn("config.yaml updated", out)

    def test_skill_dirs_hold_skills(self):
        # In the image each SKILL_DIRS entry must exist; from a checkout, the same paths
        # relative to the repo (the image copies skills/ and backends/hermes/plugin/ there).
        in_image = Path("/opt/parley/backends/hermes/plugin").is_dir()
        names = []
        for skill_dir in configure.SKILL_DIRS:
            root = Path(skill_dir) if in_image else HERE.parents[2] / Path(skill_dir).relative_to("/opt/parley")
            found = [p.parent.name for p in root.glob("*/SKILL.md")]
            self.assertTrue(found, skill_dir)
            names += found
        self.assertEqual(len(names), len(set(names)), "the same skill in two folders")

    def test_fresh_config_is_stable_on_the_next_boot(self):
        first, _ = self.run_configure()
        second, out = self.run_configure()
        self.assertEqual(first, second)
        self.assertNotIn("config.yaml updated", out)

    def test_old_box_row_is_dropped(self):
        config, out = self.run_configure({"platform_toolsets": {"cli": ["hermes-cli"],
                                                                "parley": ["hermes-parley", "parley"]}})
        self.assertNotIn("parley", config["platform_toolsets"])
        self.assertEqual(config["platform_toolsets"]["cli"], ["hermes-cli"])
        self.assertIn("removed the old box default", out)

    def test_migrated_long_list_is_kept_verbatim(self):
        config, _ = self.run_configure({"platform_toolsets": {"parley": list(MIGRATED)}})
        self.assertEqual(config["platform_toolsets"]["parley"], MIGRATED)

    def test_migrated_list_without_changes_is_not_rewritten(self):
        self.run_configure({"plugins": {"enabled": ["parley"]},
                            "skills": {"external_dirs": ["/opt/parley/skills",
                                                         "/opt/parley/backends/hermes/plugin/skills"]},
                            "platform_toolsets": {"parley": list(MIGRATED)}})
        _, out = self.run_configure()
        self.assertNotIn("config.yaml updated", out)

    def test_user_removed_terminal_stays_removed(self):
        mine = [name for name in MIGRATED if name != "terminal"]
        config, _ = self.run_configure({"platform_toolsets": {"parley": list(mine)}})
        self.assertEqual(config["platform_toolsets"]["parley"], mine)
        self.assertNotIn("terminal", config["platform_toolsets"]["parley"])

    def test_unknown_names_are_kept(self):
        row = ["terminal", "file", "web", "camofox", "yuanbao", "renamed_in_some_version", "parley"]
        config, _ = self.run_configure({"platform_toolsets": {"parley": list(row)}})
        self.assertEqual(config["platform_toolsets"]["parley"], row)

    def test_parley_is_added_to_a_user_list_that_lacks_it(self):
        config, _ = self.run_configure({"platform_toolsets": {"parley": ["terminal", "file"]}})
        self.assertEqual(config["platform_toolsets"]["parley"], ["terminal", "file", "parley"])

    def test_parley_the_user_unchecked_is_not_added_back(self):
        config, _ = self.run_configure({
            "platform_toolsets": {"parley": ["terminal", "file"]},
            "known_plugin_toolsets": {"parley": ["mobile_device", "parley"]},
        })
        self.assertEqual(config["platform_toolsets"]["parley"], ["terminal", "file"])


class ParleyToolsetsRule(unittest.TestCase):
    def test_rule(self):
        f = configure.parley_toolsets
        self.assertIsNone(f(None))
        self.assertIsNone(f(["hermes-parley", "parley"]))
        self.assertIsNone(f(["parley", "hermes-parley"]))
        self.assertIsNone(f(["hermes-parley"]))
        self.assertEqual(f([]), [])  # Hermes reads an empty list as "no tools at all"
        self.assertEqual(f(["hermes-cli"]), ["hermes-cli", "parley"])
        self.assertEqual(f(["web"], ["parley"]), ["web"])
        self.assertEqual(f(["web"], ["mobile_device"]), ["web", "parley"])
        self.assertEqual(f("[terminal]"), "[terminal]")  # not a list: Hermes' own warning handles it


if __name__ == "__main__":
    unittest.main()
