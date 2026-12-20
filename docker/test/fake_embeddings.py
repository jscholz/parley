"""A stand-in OpenAI-compatible embeddings server for testing the box's Memory
step ("An embedding server you already run") with no model and no account.

Vectors are deterministic: words hash into buckets (a bag of words), so texts
that share words are close and a recall test still finds what was saved. The
length is --dims; a request's `dimensions` shortens it when --honour-dimensions
is given (like OpenAI), and is ignored otherwise (like llama.cpp). --key makes
it require that bearer key. Every request is logged as one JSON line to
FAKE_EMBED_LOG (model, count, dimensions asked, auth seen) so a test can check
what arrived and that the key went where it should.

  python3 fake_embeddings.py --port 8992 --dims 768
  python3 fake_embeddings.py --port 8993 --dims 2560            # too long for the index
  python3 fake_embeddings.py --port 8994 --dims 2560 --honour-dimensions
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = os.environ.get("FAKE_EMBED_LOG", "/tmp/fake-embed.jsonl")


def vector(text: str, dims: int) -> list[float]:
    v = [0.0] * dims
    for word in re.findall(r"[a-z0-9]+", text.lower()):
        h = int.from_bytes(hashlib.sha256(word.encode()).digest()[:8], "big")
        v[h % dims] += 1.0 if (h >> 63) & 1 else -1.0
    if not any(v):
        v[0] = 1.0
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8992)
    ap.add_argument("--dims", type=int, default=768)
    ap.add_argument("--honour-dimensions", action="store_true")
    ap.add_argument("--key", default="")
    ap.add_argument("--delay-ms", type=int, default=0, help="per request, to make a re-index observable")
    args = ap.parse_args()

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _json(self, code, body):
            raw = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path.startswith("/health"):
                return self._json(200, {"status": "ok"})
            self._json(200, {"object": "list", "data": [{"id": "fake-embed", "object": "model"}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            auth = self.headers.get("Authorization", "")
            texts = body.get("input")
            texts = [texts] if isinstance(texts, str) else texts or []
            asked = body.get("dimensions")
            with open(LOG, "a") as f:
                f.write(json.dumps({"t": time.time(), "model": body.get("model"), "n": len(texts), "dimensions": asked,
                                    "auth": bool(auth), "auth_ok": (not args.key) or auth == f"Bearer {args.key}"}) + "\n")
            if args.key and auth != f"Bearer {args.key}":
                return self._json(401, {"error": {"message": "invalid api key"}})
            if args.delay_ms:
                time.sleep(args.delay_ms / 1000)
            dims = args.dims
            if args.honour_dimensions and isinstance(asked, int) and 0 < asked < dims:
                vecs = [vector(t, dims)[:asked] for t in texts]
            else:
                vecs = [vector(t, dims) for t in texts]
            self._json(200, {"object": "list", "model": body.get("model"),
                             "data": [{"object": "embedding", "index": i, "embedding": v} for i, v in enumerate(vecs)],
                             "usage": {"prompt_tokens": 1, "total_tokens": 1}})

    ThreadingHTTPServer(("127.0.0.1", args.port), H).serve_forever()


if __name__ == "__main__":
    main()
