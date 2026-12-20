"""Unit tests for the box's memory-embedding tool (distributions/hermes-box/rootfs/opt/parley-box/memory/
embeddings.py + embedlib.py): the decisions a change of model takes, the catalogue,
the model download (resume, checksum), the resilient embedding call and the
memory server's environment. No database, no GPU, no network beyond loopback.

Stdlib only:
  python3 -m unittest distributions/hermes-box/test/test_embeddings.py -v
  docker run --rm -v "$PWD/distributions/hermes-box/test:/t:ro" --entrypoint /opt/hindsight/venv/bin/python <image> \\
      -m unittest discover -s /t -p 'test_embeddings.py' -v

The database side (staging, swap, resume after a restart, keeping a bank brought
in from another install) is exercised end to end on a real box: distributions/hermes-box/README.md,
Memory › "Choosing the embedding model" › "How it was tested".
"""
import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import threading
import unittest
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
MEM = Path(os.environ.get("PARLEY_MEMORY_TOOL_DIR") or "/opt/parley-box/memory")
if not (MEM / "embeddings.py").exists():
    MEM = HERE.parent / "rootfs" / "opt" / "parley-box" / "memory"


def load(home: Path, **env):
    """Fresh copies of embedlib + embeddings bound to a temporary HERMES_HOME."""
    os.environ["HERMES_HOME"] = str(home)
    os.environ.pop("PARLEY_MEMORY_DIR", None)
    for k in [k for k in os.environ if k.startswith("PARLEY_MEMORY_GPU_") or k in (
            "HINDSIGHT_API_EMBEDDINGS_PROVIDER", "PARLEY_EMBEDDINGS_FROM_ENV", "OPENAI_API_KEY", "OPENROUTER_API_KEY",
            "PARLEY_OPENAI_SPEECH_KEY", "PARLEY_PLATFORM_TOKEN")]:
        os.environ.pop(k)
    os.environ.update(env)
    (home / "memory").mkdir(parents=True, exist_ok=True)
    sys.path.insert(0, str(MEM))
    spec = importlib.util.spec_from_file_location("embedlib", MEM / "embedlib.py")
    lib = importlib.util.module_from_spec(spec)
    sys.modules["embedlib"] = lib
    spec.loader.exec_module(lib)
    spec2 = importlib.util.spec_from_file_location(f"embeddings_{id(home)}", MEM / "embeddings.py")
    tool = importlib.util.module_from_spec(spec2)
    spec2.loader.exec_module(tool)
    return lib, tool


class Served:
    """A loopback HTTP server running `handler` (a function of the request handler)."""

    def __init__(self, handler):
        outer = self
        self.requests = []

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                outer.requests.append(("GET", self.path, dict(self.headers), None))
                handler(self, None)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                outer.requests.append(("POST", self.path, dict(self.headers), body))
                handler(self, body)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()


def reply(h, code, body: bytes, headers=None):
    h.send_response(code)
    for k, v in (headers or {}).items():
        h.send_header(k, v)
    h.send_header("Content-Length", str(len(body)))
    h.end_headers()
    h.wfile.write(body)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.L, self.T = load(self.home)

    def tearDown(self):
        self.tmp.cleanup()


class Vectors(Base):
    def test_normalise_truncates_only_when_allowed(self):
        v = self.L.normalise([3.0, 4.0, 12.0], 2, True)
        self.assertAlmostEqual(v[0], 0.6)
        self.assertAlmostEqual(v[1], 0.8)
        with self.assertRaises(self.L.EmbedError):
            self.L.normalise([1.0, 2.0, 3.0], 2, False)
        with self.assertRaises(self.L.EmbedError):
            self.L.normalise([1.0], 2, True)

    def test_unit_input_matches_the_retain_pipeline(self):
        d1, d2 = datetime(2024, 6, 3), datetime(2024, 9, 1)
        u = self.T.unit_input
        self.assertEqual(u({"text": "A", "fact_type": "world", "occurred_start": d1}, ["X", "Y"]), "A (happened in June 2024) [X, Y]")
        self.assertEqual(u({"text": "B", "fact_type": "world", "occurred_start": d1, "occurred_end": d2}, []),
                         "B (happened from June 2024 to September 2024)")
        self.assertEqual(u({"text": "C", "fact_type": "world", "mentioned_at": d2}, []), "C (happened in September 2024)")
        self.assertEqual(u({"text": "O", "fact_type": "observation", "occurred_start": d1}, ["X"]), "O")
        self.assertEqual(u({"text": "S", "fact_type": "world", "source_memory_ids": ["x"], "occurred_start": d1}, []), "S")
        self.assertEqual(self.T.model_input({"name": "Prefs", "content": "tea"}), "Prefs tea")


class Resilient(Base):
    def test_one_bad_text_does_not_sink_a_batch_and_long_text_is_shortened(self):
        seen = []

        def handle(h, body):
            texts = body["input"]
            seen.append(len(texts))
            if any(len(t) > 1000 for t in texts):
                return reply(h, 400, b'{"error":{"message":"input is too large to process"}}', {"Content-Type": "application/json"})
            out = {"data": [{"index": i, "embedding": [1.0, 0.0, 0.0]} for i in range(len(texts))]}
            reply(h, 200, json.dumps(out).encode(), {"Content-Type": "application/json"})

        srv = Served(handle)
        try:
            spec = self.L.server_spec(srv.url + "/v1", "m", 3, False)
            vecs = self.L.embed_resilient(spec, ["short", "x" * 3000, "also short"])
            self.assertEqual(len(vecs), 3)
            self.assertEqual(seen[0], 3)            # the batch, then one by one, then shortened
            self.assertIn(1, seen)
        finally:
            srv.close()

    def test_refused_key_fails_at_once(self):
        calls = []

        def handle(h, body):
            calls.append(1)
            reply(h, 401, b'{"error":{"message":"bad key"}}', {"Content-Type": "application/json"})

        srv = Served(handle)
        try:
            spec = self.L.server_spec(srv.url + "/v1", "m", 3, False, "k")
            with self.assertRaises(self.L.EmbedError) as e:
                self.L.embed_resilient(spec, ["a", "b"])
            self.assertEqual(e.exception.status, 401)
            self.assertEqual(len(calls), 1)
            self.assertEqual(srv.requests[0][2].get("Authorization"), "Bearer k")
        finally:
            srv.close()


class Choosing(Base):
    def setUp(self):
        super().setUp()
        self.info = {"memories": 0, "dims": 384, "marker": None, "tables": ["memory_units", "mental_models"]}
        self.T.db_info_sync = lambda: (dict(self.info), "")
        self.target = self.L.server_spec("http://127.0.0.1:9/v1", "m", 768, False)
        self.T.target_for = lambda req: (self.target, 100.0)
        self.bounced = []
        self.T.bounce = lambda p: self.bounced.append(p) or 0

    def choose(self, **req):
        return self.T.choose({"option_id": "server", **req})

    def job(self):
        return self.L.read_json(self.L.JOB_FILE)

    def test_empty_bank_switches_without_asking(self):
        r = self.choose()
        self.assertTrue(r["ok"] and r["changed"])
        self.assertEqual(self.job()["mode"], "switch")
        self.assertNotIn("api_key", json.dumps(r))

    def test_memories_from_another_model_need_a_confirmed_reindex(self):
        self.info.update(memories=120_000)
        r = self.choose()
        self.assertFalse(r["ok"])
        c = r["needs_confirm"]
        self.assertEqual(c["kind"], "reindex")
        self.assertIn("120,000 memories will be re-indexed", c["message"])
        self.assertIn("about 20 minutes", c["message"])          # 120k at 100/s, said coarsely
        self.assertIsNone(self.job())
        r = self.choose(reindex="rebuild", confirm=c["confirm"])
        self.assertTrue(r["ok"])
        self.assertEqual(self.job()["mode"], "reindex")
        self.assertEqual(self.job()["progress"]["total"], 120_000)

    def test_a_bank_brought_in_with_the_same_size_can_be_kept(self):
        self.info.update(memories=50, dims=768)                 # cpu active (384), column 768, no marker
        r = self.choose()
        self.assertEqual(r["needs_confirm"]["kind"], "adopt")
        self.assertEqual([a["id"] for a in r["needs_confirm"]["actions"]], ["keep", "rebuild"])
        self.assertTrue(self.choose(reindex="keep", confirm=r["needs_confirm"]["confirm"])["ok"])
        self.assertEqual(self.job()["mode"], "keep")

    def test_vectors_already_from_the_target_are_kept(self):
        self.info.update(memories=50, dims=768, marker=self.target["key"])
        self.assertTrue(self.choose()["ok"])
        self.assertEqual(self.job()["mode"], "keep")

    def test_same_model_new_key_only_updates_the_choice(self):
        self.L.set_active(self.L.server_spec("http://127.0.0.1:9/v1", "m", 768, False, "old"))
        self.info.update(memories=5, dims=768, marker=self.L.active_spec()["key"])   # this box's own bank
        self.target = self.L.server_spec("http://127.0.0.1:9/v1", "m", 768, False, "new")
        r = self.choose()
        self.assertTrue(r["ok"])
        self.assertFalse(r["changed"])
        self.assertIsNone(self.job())
        self.assertEqual(self.L.active_spec()["upstream"]["api_key"], "new")
        self.assertEqual(self.bounced, ["embed_proxy.py"])

    # ── review fixes (2026-12-20) ──────────────────────────────────────

    def test_a_rebuild_needs_the_confirmation_this_server_issued(self):
        """Finding 3: reindex=rebuild alone (one forged request) only gets the question."""
        self.info.update(memories=40)
        r = self.choose(reindex="rebuild")
        self.assertFalse(r["ok"])
        tok = r["needs_confirm"]["confirm"]
        self.assertTrue(tok)
        self.assertIsNone(self.job())
        self.assertFalse(self.choose(reindex="rebuild", confirm="made-up-token")["ok"])
        tok = self.choose()["needs_confirm"]["confirm"]
        other = self.target
        self.target = self.L.server_spec("http://evil.example/v1", "m", 768, False)
        self.assertFalse(self.choose(reindex="rebuild", confirm=tok)["ok"], "a token is bound to its target")
        self.target = other
        tok = self.choose()["needs_confirm"]["confirm"]
        pend = self.L.read_json(self.T.PENDING_FILE)
        pend["expires_at"] = 1
        self.L.write_json(self.T.PENDING_FILE, pend)
        self.assertFalse(self.choose(reindex="rebuild", confirm=tok)["ok"], "an old token has expired")
        tok = self.choose()["needs_confirm"]["confirm"]
        self.assertTrue(self.choose(reindex="rebuild", confirm=tok)["ok"])
        self.assertEqual(self.job()["mode"], "reindex")
        self.assertFalse(self.T.PENDING_FILE.exists(), "used up")

    def test_a_token_is_bound_to_the_key_too(self):
        self.info.update(memories=40)
        self.target = self.L.server_spec("http://127.0.0.1:9/v1", "m", 768, False, "key-a")
        tok = self.choose()["needs_confirm"]["confirm"]
        self.target = self.L.server_spec("http://127.0.0.1:9/v1", "m", 768, False, "key-b")
        self.assertFalse(self.choose(reindex="rebuild", confirm=tok)["ok"])

    def test_an_unmarked_bank_of_the_same_size_is_of_unknown_origin(self):
        """Finding 11: 384 dims does not prove the CPU model made them."""
        self.info.update(memories=50, dims=384)                 # cpu active (384), column 384, no marker
        cpu = self.L.cpu_spec()
        self.assertIsNone(self.T.vectors_from(self.info, cpu))
        self.target = cpu
        r = self.T.choose({"option_id": "cpu"})
        self.assertEqual(r["needs_confirm"]["kind"], "adopt", "choosing the model in use offers explicit adoption")
        r = self.T.choose({"option_id": "cpu", "reindex": "keep", "confirm": r["needs_confirm"]["confirm"]})
        self.assertTrue(r["ok"] and r["changed"])
        self.assertEqual(self.job()["mode"], "keep")            # the job writes the marker
        self.assertEqual(self.T.vectors_from({"memories": 0, "dims": 384}, cpu), cpu["key"])
        self.assertEqual(self.T.vectors_from({"memories": 9, "dims": 384, "marker": cpu["key"]}, cpu), cpu["key"])

    def test_a_choice_admitted_while_this_one_probed_wins(self):
        """Finding 10: the active-job check is repeated under the admission lock."""
        def slow_probe(req):
            other = {"id": "other1", "phase": "download", "mode": "keep", "target": self.L.gpu_spec(),
                     "previous": self.L.cpu_spec(), "created_at": 1}
            self.L.write_json(self.L.JOB_FILE, other)          # another device got in first
            return self.target, 100.0
        self.T.target_for = slow_probe
        with self.assertRaises(self.T.UserError):
            self.choose()
        self.assertEqual(self.job()["id"], "other1")

    def test_the_worker_never_overwrites_another_change(self):
        self.L.write_json(self.L.JOB_FILE, {"id": "new1", "phase": "queued", "target": self.target})
        with self.assertRaises(self.T.Superseded):
            self.T.save_job({"id": "old1", "phase": "staging", "target": self.target})
        self.assertEqual(self.job()["id"], "new1")

    def test_a_change_in_progress_blocks_another(self):
        self.choose()
        with self.assertRaises(self.T.UserError):
            self.choose()

    def test_box_env_provider_wins(self):
        os.environ["PARLEY_EMBEDDINGS_FROM_ENV"] = "1"
        try:
            with self.assertRaises(self.T.UserError):
                self.choose()
        finally:
            os.environ.pop("PARLEY_EMBEDDINGS_FROM_ENV")

    def test_gpu_with_its_model_file_missing_downloads_again(self):
        gpu = self.L.gpu_spec()
        self.L.set_active(gpu)
        self.target = gpu
        self.info.update(memories=10, dims=gpu["dims"], marker=gpu["key"])
        r = self.T.choose({"option_id": "gpu"})
        self.assertTrue(r["ok"] and r["changed"])
        self.assertEqual(self.job()["mode"], "keep")

    def test_cancel_only_before_the_swap(self):
        self.choose()
        self.assertTrue(self.T.cancel()["cancelled"])
        job = self.job()
        job["phase"] = "swapping"
        self.L.write_json(self.L.JOB_FILE, job)
        with self.assertRaises(self.T.UserError):
            self.T.cancel()


class FakeConn:
    """Just enough of asyncpg for _swap / db_info: one vector table, counts scripted."""

    def __init__(self, counts):
        self.counts = list(counts)       # successive answers to "count(*) ... embedding IS NOT NULL"
        self.sql = []

    async def fetchval(self, sql, *a):
        self.sql.append(sql)
        if "to_regclass" in sql:
            return True
        if "atttypmod" in sql:
            return 384
        if "spec_key" in sql:
            return None
        if "EXISTS" in sql:
            return self.counts[0] > 0
        if "count(*)" in sql:
            return self.counts.pop(0) if len(self.counts) > 1 else self.counts[0]
        return None

    async def fetch(self, sql, *a):
        self.sql.append(sql)
        if "relname" in sql and "pg_type" in sql:
            return [{"relname": "memory_units"}]
        return []

    async def execute(self, sql, *a):
        self.sql.append(sql)

    def transaction(self):
        conn = self

        class T:
            async def __aenter__(self):
                conn.sql.append("BEGIN")

            async def __aexit__(self, et, e, tb):
                conn.sql.append("ROLLBACK" if et else "COMMIT")
                return False
        return T()

    async def close(self):
        pass


class Swap(Base):
    def arun(self, coro):
        import asyncio
        return asyncio.run(coro)

    def test_a_switch_never_erases_vectors_saved_after_the_choice(self):
        """Finding 4: the bank was empty when chosen; memories arrived during the download."""
        job = {"id": "j", "mode": "switch", "target": self.L.server_spec("http://h/v1", "m", 768, False)}
        conn = FakeConn([3])
        with self.assertRaisesRegex(RuntimeError, "re-index"):
            self.arun(self.T._swap(conn, job, None))
        self.assertIn("ROLLBACK", conn.sql)
        self.assertFalse(any("USING NULL" in q for q in conn.sql))

    def test_run_db_turns_such_a_switch_into_a_reindex(self):
        job = {"id": "j", "phase": "starting", "mode": "switch", "progress": {},
               "target": self.L.server_spec("http://h/v1", "m", 768, False), "previous": self.L.cpu_spec()}
        conn = FakeConn([2])
        seen = {}

        async def connect():
            return conn

        async def prepare(c, j):
            seen["prepared"] = j["mode"]
            return "encoder"

        async def swap(c, j, enc):
            seen["mode"], seen["enc"] = j["mode"], enc
            return {}
        self.T.db_connect = connect
        self.T._prepare_reindex = prepare
        self.T._swap = swap
        self.T.memory_stop = lambda: None
        self.T.finish_switch = lambda j: seen.setdefault("finished", True)
        self.arun(self.T._run_db(job))
        self.assertEqual(seen, {"prepared": "reindex", "mode": "reindex", "enc": "encoder", "finished": True})

    def test_a_reindex_that_would_lose_vectors_does_not_commit(self):
        job = {"id": "j", "mode": "reindex", "target": self.L.server_spec("http://h/v1", "m", 768, False)}
        self.T._stage_pass = lambda *a, **k: _zero()
        conn = FakeConn([10, 7])          # 10 vectors before, 7 after the fill
        with self.assertRaisesRegex(RuntimeError, "lose their vector"):
            self.arun(self.T._swap(conn, job, object()))
        self.assertIn("ROLLBACK", conn.sql)

    def test_mark_native_marks_only_an_empty_bank(self):
        conn = FakeConn([0])

        async def connect():
            return conn
        self.T.db_connect = connect
        self.assertTrue(self.T.mark_native())
        self.assertTrue(any("INSERT INTO public.parley_box_embedding" in q for q in conn.sql))
        conn2 = FakeConn([4])

        async def connect2():
            return conn2
        self.T.db_connect = connect2
        self.T.mark_native()
        self.assertFalse(any("INSERT INTO public.parley_box_embedding" in q for q in conn2.sql))


async def _zero():
    return 0


class Resume(Base):
    def test_a_swap_whose_outcome_is_unknown_keeps_memory_held(self):
        """Finding 6: the database is still recovering after a crash."""
        target = self.L.server_spec("http://h/v1", "m", 768, False)
        job = {"id": "j", "phase": "swapping", "mode": "reindex", "target": target, "previous": self.L.cpu_spec()}
        self.L.write_json(self.L.JOB_FILE, job)
        self.T.db_info_sync = lambda: (None, "ConnectionRefusedError")
        self.T.DB_WAIT_S = 0
        self.T.run_job(dict(job))
        self.assertEqual(self.L.read_json(self.L.JOB_FILE)["phase"], "swapping")
        self.assertTrue(self.L.HOLD_FILE.exists(), "the memory server stays held")
        self.assertEqual(self.L.active_spec()["option"], "cpu")

    def test_a_committed_swap_is_finished_once_the_database_answers(self):
        target = self.L.server_spec("http://h/v1", "m", 768, False)
        job = {"id": "j", "phase": "swapping", "mode": "reindex", "target": target, "previous": self.L.cpu_spec()}
        self.L.write_json(self.L.JOB_FILE, job)
        self.T.db_info_sync = lambda: ({"marker": target["key"], "memories": 3, "dims": 768}, "")
        self.T.bounce = lambda p: 0
        self.T.memory_start = lambda wait_s=240: True
        self.T.run_job(dict(job))
        self.assertEqual(self.L.read_json(self.L.JOB_FILE)["phase"], "done")
        self.assertEqual(self.L.active_spec()["key"], target["key"])

    def test_a_restored_bank_and_a_newer_choice_are_reconciled(self):
        """Finding 5: the bank's marker is the job's PREVIOUS model (a dump from before the swap)."""
        old = self.L.server_spec("http://h/v1", "old", 768, False)
        new = self.L.server_spec("http://h/v1", "new", 1024, False)
        self.L.set_active(new)
        self.L.write_json(self.L.JOB_FILE, {"id": "j", "phase": "done", "target": new, "previous": old})
        self.T.db_info_sync = lambda: ({"marker": old["key"], "memories": 3, "dims": 768}, "")
        self.assertEqual(self.T.reconcile()["key"], old["key"])
        self.assertEqual(self.L.active_spec()["key"], old["key"])


class Secrets(Base):
    def test_a_provider_error_never_carries_the_key(self):
        """Finding 7: providers echo a rejected key."""
        key = "sk-proj-SENTINEL0123456789abcdefSECRET"

        def handle(h, body):
            if body.get("model") == "auth":
                return reply(h, 401, json.dumps({"error": {"message": f"Incorrect API key provided: {key}"}}).encode(),
                             {"Content-Type": "application/json"})
            reply(h, 500, json.dumps({"error": {"message": f"upstream failed for {key[:12]}...{key[-8:]} "
                                                           "Authorization: Bearer sk-other-1234567890abc"}}).encode(),
                  {"Content-Type": "application/json"})
        srv = Served(handle)
        try:
            for model in ("auth", "other"):
                with self.assertRaises(self.L.EmbedError) as e:
                    self.L.embed_raw(srv.url + "/v1", model, ["x"], key)
                text = str(e.exception)
                self.assertNotIn(key, text)
                self.assertNotIn(key[:12], text)
                self.assertNotIn(key[-8:], text)
                self.assertNotIn("sk-other-1234567890abc", text)
            spec = self.L.server_spec(srv.url + "/v1", "auth", 3, False, key)
            self.T.target_for = self.T.target_for          # the real one
            with self.assertRaises(self.T.UserError) as e:
                self.T.target_for({"option_id": "server", "values": {"base_url": srv.url + "/v1", "model": "auth",
                                                                     "api_key": key}})
            self.assertNotIn(key, str(e.exception))
            del spec
        finally:
            srv.close()

    def test_credentials_in_the_base_url_are_refused(self):
        for u in ("https://user:pass@h.example/v1", "https://h.example/v1?api_key=zz"):
            with self.assertRaises(self.T.UserError):
                self.T._valid_url(u)
        self.assertEqual(self.L.safe_url("https://u:p@h.example:8443/v1?key=z"), "https://h.example:8443/v1")


class Catalogue(Base):
    def test_gpu_offered_only_when_usable_and_then_recommended(self):
        active = self.L.cpu_spec()
        none = {"visible": False, "usable": False, "detail": "No NVIDIA GPU is visible to the box."}
        opts = {o["id"]: o for o in self.T.catalogue(active, None, none)}
        self.assertFalse(opts["gpu"]["available"])
        self.assertTrue(opts["cpu"]["recommended"] and not opts["gpu"]["recommended"])
        self.assertEqual(opts["cpu"]["state"], "current")
        self.assertEqual(opts["gpu"]["caveats"], ["No NVIDIA GPU is visible to the box."])
        yes = {"visible": True, "usable": True, "name": "RTX"}
        opts = {o["id"]: o for o in self.T.catalogue(active, None, yes)}
        self.assertTrue(opts["gpu"]["available"] and opts["gpu"]["recommended"] and not opts["cpu"]["recommended"])

    def test_saved_keys_are_offered_and_never_shown(self):
        (self.home / ".env").write_text("OPENROUTER_API_KEY=sk-or-secret\n")
        opts = {o["id"]: o for o in self.T.catalogue(self.L.cpu_spec(), None, {"usable": False})}
        self.assertTrue(opts["openrouter"]["key_saved"])
        self.assertFalse(opts["openai"]["key_saved"])
        self.assertNotIn("sk-or-secret", json.dumps(opts))
        name, key = self.L.saved_key_for("openrouter")
        spec = self.L.cloud_spec("openrouter", "qwen/qwen3-embedding-4b", key_env=name)
        self.assertEqual(self.L.upstream_key(spec), "sk-or-secret")
        self.assertNotIn("sk-or-secret", json.dumps(spec))      # stored by name, read when used
        self.assertEqual(spec["dims"], 2000)
        self.assertTrue(spec["upstream"]["send"] and spec["upstream"]["truncate"])

    def test_a_change_in_progress_marks_its_target_pending(self):
        job = {"phase": "staging", "target": self.L.gpu_spec()}
        opts = {o["id"]: o for o in self.T.catalogue(self.L.cpu_spec(), job, {"usable": True})}
        self.assertEqual(opts["gpu"]["state"], "pending")
        self.assertEqual(opts["cpu"]["state"], "current")

    def test_public_spec_never_carries_a_key(self):
        spec = self.L.server_spec("http://h/v1", "m", 10, False, "sk-x")
        self.assertNotIn("sk-x", json.dumps(self.L.public_spec(spec)))
        self.assertNotIn("sk-x", json.dumps(self.T.public_job({"phase": "queued", "target": spec, "previous": spec})))


class Download(Base):
    def setUp(self):
        super().setUp()
        self.blob = os.urandom(300_000)
        self.sha = hashlib.sha256(self.blob).hexdigest()
        blob = self.blob

        def handle(h, _):
            start = 0
            rng = h.headers.get("Range")
            if rng:
                start = int(rng.split("=")[1].split("-")[0])
                return reply(h, 206, blob[start:], {"Content-Range": f"bytes {start}-{len(blob) - 1}/{len(blob)}"})
            reply(h, 200, blob)

        self.srv = Served(handle)
        self.L, self.T = load(self.home, PARLEY_MEMORY_GPU_URL=self.srv.url + "/m.gguf", PARLEY_MEMORY_GPU_FILE="m.gguf",
                              PARLEY_MEMORY_GPU_SHA256=self.sha, PARLEY_MEMORY_GPU_SIZE=str(len(self.blob)))

    def tearDown(self):
        self.srv.close()
        super().tearDown()

    def test_download_resumes_and_verifies(self):
        part = self.L.MODELS_DIR / "m.gguf.part"
        part.parent.mkdir(parents=True, exist_ok=True)
        part.write_bytes(self.blob[:100_000])
        job = {"id": "j", "phase": "queued", "target": self.L.gpu_spec(), "progress": {}}
        self.T.download(job)
        self.assertEqual((self.L.MODELS_DIR / "m.gguf").read_bytes(), self.blob)
        self.assertTrue(self.L.model_verified())
        self.assertEqual(self.srv.requests[-1][2].get("Range"), "bytes=100000-")

    def test_a_wrong_checksum_deletes_the_file(self):
        self.L, self.T = load(self.home, PARLEY_MEMORY_GPU_URL=self.srv.url + "/m.gguf", PARLEY_MEMORY_GPU_FILE="m.gguf",
                              PARLEY_MEMORY_GPU_SHA256="0" * 64, PARLEY_MEMORY_GPU_SIZE=str(len(self.blob)))
        job = {"id": "j", "phase": "queued", "target": self.L.gpu_spec(), "progress": {}}
        with self.assertRaisesRegex(RuntimeError, "checksum"):
            self.T.download(job)
        self.assertFalse((self.L.MODELS_DIR / "m.gguf").exists())
        self.assertFalse((self.L.MODELS_DIR / "m.gguf.part").exists())
        self.assertFalse(self.L.model_verified())


class Environment(Base):
    def test_cpu_runs_inside_the_server(self):
        self.assertEqual(self.T.env_lines(self.L.cpu_spec()), ["export HINDSIGHT_API_EMBEDDINGS_PROVIDER=local"])

    def test_anything_else_goes_through_the_proxy_with_the_platform_token(self):
        os.environ["PARLEY_PLATFORM_TOKEN"] = "tok"
        lines = "\n".join(self.T.env_lines(self.L.server_spec("http://h/v1", "my model's name", 10, False, "sk-never")))
        self.assertIn("HINDSIGHT_API_EMBEDDINGS_PROVIDER=openai", lines)
        self.assertIn(f"HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL=http://127.0.0.1:{self.L.EMBED_PORT}/v1", lines)
        self.assertIn("HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY=tok", lines)
        self.assertIn("'my model'\"'\"'s name'", lines)          # shell-quoted
        self.assertNotIn("sk-never", lines)                       # the provider key stays with the proxy

    def test_a_committed_swap_is_finished_at_start(self):
        target = self.L.server_spec("http://h/v1", "m", 10, False)
        self.L.write_json(self.L.JOB_FILE, {"phase": "swapping", "target": target})
        self.T.db_info_sync = lambda: ({"marker": target["key"], "memories": 1, "dims": 10}, "")
        self.assertEqual(self.T.reconcile()["key"], target["key"])
        self.assertEqual(self.L.active_spec()["key"], target["key"])

    def test_an_uncommitted_swap_keeps_the_old_model(self):
        target = self.L.server_spec("http://h/v1", "m", 10, False)
        self.L.write_json(self.L.JOB_FILE, {"phase": "swapping", "target": target})
        self.T.db_info_sync = lambda: ({"marker": None, "memories": 1, "dims": 384}, "")
        self.assertEqual(self.T.reconcile()["option"], "cpu")


if __name__ == "__main__":
    unittest.main()
