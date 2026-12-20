"""The box's embedding proxy (s6 service memory-embed): the one OpenAI-compatible
/v1/embeddings the memory server talks to when memory does not embed on the
CPU in-process.

It serves the ACTIVE choice (memory/embedding.json, embedlib.py says what the
choices are): it holds the provider key, asks for `dimensions` where the
provider supports it, shortens Matryoshka vectors to the stored size,
re-normalises, retries a batch text by text when one text is rejected, and
counts what happened for the health check (GET /health). A choice of `cpu`
parks it: nothing listens.

Loopback only, and gated with the platform token the box's services share
(the memory server sends it as its "API key"), so another program on the
machine cannot spend the owner's provider key through it.

Same shape as the reference install's scripts/embed-router.py, without the
cloud fallback: a box spends money only on what its owner chose.
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import embedlib as L  # noqa: E402

SPEC = L.active_spec()
TOKEN = os.environ.get("PARLEY_PLATFORM_TOKEN") or L.env_file_values(L.HOME / ".env").get("PARLEY_PLATFORM_TOKEN", "")
STATS = {"ok": 0, "failed": 0, "texts": 0, "last_ok_at": None, "last_error": None, "last_error_at": None, "last_ms": None,
         "started_at": time.time()}
LOCK = threading.Lock()


def upstream_up() -> bool | None:
    if SPEC.get("option") != "gpu":
        return None
    base = SPEC["upstream"]["base_url"].rsplit("/v1", 1)[0]
    try:
        with urllib.request.urlopen(base + "/health", timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


class Handler(BaseHTTPRequestHandler):
    server_version = "parley-embed/1"

    def log_message(self, fmt, *args):  # quiet: health polls would flood the log
        pass

    def _json(self, code: int, body) -> None:
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _authorised(self) -> bool:
        return not TOKEN or self.headers.get("Authorization", "") == f"Bearer {TOKEN}"

    def do_GET(self):
        if self.path.startswith("/health"):
            with LOCK:
                st = dict(STATS)
            up = upstream_up()
            pub = L.public_spec(SPEC) or {}
            ok = up is not False and not (st["last_error_at"] and (not st["last_ok_at"] or st["last_error_at"] > st["last_ok_at"]))
            return self._json(200 if ok else 503, {"status": "ok" if ok else "degraded", **pub, "upstream_up": up, **st})
        if self.path.startswith("/v1/models"):
            return self._json(200, {"object": "list", "data": [{"id": SPEC["model"], "object": "model", "owned_by": "parley-box"}]})
        self._json(404, {"error": {"message": "not found"}})

    def do_POST(self):
        if not self.path.startswith("/v1/embeddings"):
            return self._json(404, {"error": {"message": "not found"}})
        if not self._authorised():
            return self._json(401, {"error": {"message": "unauthorised"}})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n) or b"{}") if 0 < n <= 32 << 20 else None
        except ValueError:
            body = None
        raw = body.get("input") if isinstance(body, dict) else None
        texts = [raw] if isinstance(raw, str) else raw
        if not isinstance(texts, list) or not texts or not all(isinstance(t, str) for t in texts):
            return self._json(400, {"error": {"message": "input must be a string or a list of strings"}})
        t0 = time.monotonic()
        try:
            vecs = L.embed_resilient(SPEC, texts)
        except L.EmbedError as e:
            with LOCK:
                STATS["failed"] += 1
                STATS["last_error"] = str(e)[:300]
                STATS["last_error_at"] = time.time()
            print(f"[memory-embed] {len(texts)} texts FAILED: {e}", flush=True)
            return self._json(502, {"error": {"message": f"embedding failed: {e}"}})
        ms = int((time.monotonic() - t0) * 1000)
        with LOCK:
            STATS["ok"] += 1
            STATS["texts"] += len(texts)
            STATS["last_ok_at"] = time.time()
            STATS["last_ms"] = ms
        chars = sum(len(t) for t in texts)
        self._json(200, {"object": "list", "model": SPEC["model"],
                         "data": [{"object": "embedding", "index": i, "embedding": v} for i, v in enumerate(vecs)],
                         "usage": {"prompt_tokens": chars // 4, "total_tokens": chars // 4}})


def main() -> None:
    if not L.proxy_wanted():
        while True:          # the CPU model runs inside the memory server; a change bounces this process
            time.sleep(3600)
    print(f"[memory-embed] serving {L.label_of(SPEC)} · {SPEC['model']} · {SPEC['dims']} dims on 127.0.0.1:{L.EMBED_PORT}",
          flush=True)
    ThreadingHTTPServer(("127.0.0.1", int(L.EMBED_PORT)), Handler).serve_forever()


if __name__ == "__main__":
    main()
