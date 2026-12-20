"""Unit tests for the box's memory health check (distributions/hermes-box/rootfs/opt/parley-box/memory/health.py).

Stdlib only:
  python3 -m unittest distributions/hermes-box/test/test_health.py -v
  docker run --rm -v "$PWD/distributions/hermes-box/test:/t:ro" --entrypoint /opt/hindsight/venv/bin/python <image> \\
      -m unittest discover -s /t -p 'test_health.py' -v
"""
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
MEM = Path(os.environ.get("PARLEY_MEMORY_TOOL_DIR") or "/opt/parley-box/memory")
if not (MEM / "health.py").exists():
    MEM = HERE.parent / "rootfs" / "opt" / "parley-box" / "memory"


def load(home: Path):
    os.environ["HERMES_HOME"] = str(home)
    os.environ["PARLEY_HEALTH_STATE_DIR"] = str(home / "logs" / "health")
    sys.path.insert(0, str(MEM))
    spec = importlib.util.spec_from_file_location(f"health_{id(home)}", MEM / "health.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class HealthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.h = load(self.home)
        self.calls = []

    def tearDown(self):
        self.tmp.cleanup()

    def test_the_probe_deletes_only_the_bank_it_made(self):
        """Review finding 12: it used to DELETE a bank named `healthcheck` unconditionally."""
        def http(method, url, body=None, token="", timeout=10):
            self.calls.append((method, url))
            if url.endswith("/memories"):
                return 200, {"success": True}
            return 200, {"results": [{"text": "nothing"}]}
        self.h._http = http
        self.h.relay_status = lambda: {}
        self.h.probe()
        banks = {u.split("/banks/")[1].split("/")[0] for _, u in self.calls}
        self.assertEqual(len(banks), 1, banks)
        bank = banks.pop()
        self.assertTrue(bank.startswith("parley-health-probe-"), bank)
        self.assertNotIn("healthcheck", bank)
        deletes = [u for m, u in self.calls if m == "DELETE"]
        self.assertEqual(deletes, [f"{self.h.MEM_URL}/v1/default/banks/{bank}"], "deleted once, at the end")
        self.assertEqual(self.calls[-1][0], "DELETE")
        self.calls.clear()
        self.h.probe()
        self.assertNotIn(bank, {u.split("/banks/")[1].split("/")[0] for _, u in self.calls}, "a fresh bank each time")

    def test_the_probe_bank_is_deleted_even_when_the_probe_crashes(self):
        def http(method, url, body=None, token="", timeout=10):
            self.calls.append((method, url))
            if method == "POST":
                raise OSError("connection reset")
            return 200, None
        self.h._http = http
        with self.assertRaises(OSError):
            self.h.probe()
        self.assertEqual(self.calls[-1][0], "DELETE")
        self.assertIn("parley-health-probe-", self.calls[-1][1])

    def test_a_failed_push_is_retried_at_the_next_check(self):
        """Review finding 14: an HTTP 503 from the gateway is not a delivered alert."""
        report = "🔴 memory health\nFAIL server — memory server not answering\n"
        marker = self.home / "logs" / "health" / "memory.alerted"
        marker.parent.mkdir(parents=True, exist_ok=True)
        answers = [503, 200]

        def http(method, url, body=None, token="", timeout=10):
            self.calls.append((method, url))
            return answers.pop(0), {}
        self.h._http = http
        self.h.alert_on_transition("FAIL", report)
        self.assertFalse(marker.exists(), "not delivered: no marker")
        self.h.alert_on_transition("FAIL", report)
        self.assertTrue(marker.exists(), "delivered on the retry")
        self.h.alert_on_transition("FAIL", report)
        self.assertEqual(len(self.calls), 2, "and then once only, while it stays FAIL")


if __name__ == "__main__":
    unittest.main(verbosity=2)
