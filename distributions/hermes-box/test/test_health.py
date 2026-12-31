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
        self.h.PLATFORM_URL = "http://box.invalid:1"   # the box names its target; _http is faked
        self.h.alert_on_transition("FAIL", report)
        self.assertFalse(marker.exists(), "not delivered: no marker")
        self.h.alert_on_transition("FAIL", report)
        self.assertTrue(marker.exists(), "delivered on the retry")
        self.h.alert_on_transition("FAIL", report)
        self.assertEqual(len(self.calls), 2, "and then once only, while it stays FAIL")

    def test_no_target_means_no_push_and_no_guessed_port(self):
        """2026-12-31: unset PARLEY_PLATFORM_URL used to fall back to 127.0.0.1:8645 —
        on a host running another gateway, a real phone. Now: one log line, nothing sent."""
        os.environ.pop("PARLEY_PLATFORM_URL", None)
        os.environ["PARLEY_PLATFORM_PORT"] = "8645"   # a port alone is not a target
        try:
            h = load(self.home)
        finally:
            os.environ.pop("PARLEY_PLATFORM_PORT", None)
        self.assertEqual(h.PLATFORM_URL, "")

        def http(method, url, body=None, token="", timeout=10):
            self.calls.append((method, url))
            return 200, {}
        h._http = http
        report = "header\nFAIL server — memory server not answering\n"
        (self.home / "logs" / "health").mkdir(parents=True, exist_ok=True)
        h.alert_on_transition("FAIL", report)
        self.assertIsNone(h.relay_status())
        self.assertEqual(self.calls, [], "nothing sent anywhere")
        self.assertFalse((self.home / "logs" / "health" / "memory.alerted").exists())
        self.assertEqual(h.check_model(None)[0], "WARN")
        self.assertIn("PARLEY_PLATFORM_URL", h.check_model(None)[2])

    def test_push_goes_to_the_target_the_box_gives_with_the_token(self):
        import http.server
        import json
        import threading
        got = []

        class Stub(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                got.append((self.path, self.headers.get("Authorization"),
                            json.loads(self.rfile.read(int(self.headers["content-length"])))))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *a):
                pass
        srv = http.server.HTTPServer(("127.0.0.1", 0), Stub)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            os.environ["PARLEY_PLATFORM_URL"] = f"http://127.0.0.1:{srv.server_port}"
            os.environ["PARLEY_PLATFORM_TOKEN"] = "box-token"
            h = load(self.home)
            (self.home / "logs" / "health").mkdir(parents=True, exist_ok=True)
            h.alert_on_transition("FAIL", "header\nFAIL server — memory server not answering\n")
        finally:
            os.environ.pop("PARLEY_PLATFORM_URL", None)
            os.environ.pop("PARLEY_PLATFORM_TOKEN", None)
            srv.shutdown()
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0][:2], ("/v1/push/system", "Bearer box-token"))
        self.assertEqual(got[0][2]["title"], "Memory is not saving")


if __name__ == "__main__":
    unittest.main(verbosity=2)
