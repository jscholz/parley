"""The Parley proxy, as far as a saved bench call can see it.

Records every request a call's writers make (captures and their lines,
chat rows, the hand-over request) and answers them the way the proxy
does, so the real LiveRecorder and AgentTurns write paths run to the end.
Nothing leaves the process.
"""
import asyncio
import json
import secrets
import time

from aiohttp import web

PROBE = "/api/parley/__bench_stub__"


class StubProxy:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.origin = clock()
        self.requests = []
        self.captures = []
        self.nonce = secrets.token_hex(8)
        self.stopped = asyncio.Event()

    def attach(self, app):
        app.router.add_get(PROBE, self.probe)
        app.router.add_route("*", "/api/{rest:.*}", self.handle)

    async def probe(self, request):
        return web.json_response(dict(stub=self.nonce))

    async def ok(self, session, base):
        async with session.get(base.rstrip("/") + PROBE, timeout=4) as response:
            return response.status == 200 and (await response.json()).get("stub") == self.nonce

    async def handle(self, request):
        raw = await request.read()
        body = None
        if raw and (request.content_type or "").endswith("json"):
            try:
                body = json.loads(raw)
            except ValueError:
                body = None
        path = request.path
        entry = dict(t=round(self.clock() - self.origin, 3), method=request.method, path=path,
                     query=request.query_string or None, body=body if body is not None else (len(raw) or None))
        self.requests.append(entry)
        status, answer = self.answer(request.method, path)
        entry["status"] = status
        if path.endswith("/stop"):
            self.stopped.set()
        return web.json_response(answer, status=status)

    def answer(self, method, path):
        parts = path.strip("/").split("/")   # api parley ...
        if method != "POST" or parts[:2] != ["api", "parley"]:
            return 404, dict(error="not in the bench stub")
        rest = parts[2:]
        if rest == ["captures"]:
            cid = f"cap_{len(self.captures) + 1}_{secrets.token_hex(3)}"
            self.captures.append(cid)
            return 201, dict(capture=dict(id=cid))
        if len(rest) >= 3 and rest[0] == "captures" and rest[2] in ("activate", "lines", "live-notes", "stop",
                                                                    "segments", "frames"):
            return 200, dict(ok=True)
        if len(rest) == 3 and rest[0] == "sessions" and rest[2] == "live-rows":
            return 200, dict(ok=True)
        if rest == ["messages"]:
            return 202, dict(ok=True)
        return 404, dict(error="not in the bench stub")

    async def wait_stopped(self, timeout):
        """A capture's last write is its /stop."""
        if not self.captures:
            return True
        try:
            await asyncio.wait_for(self.stopped.wait(), timeout)
            return True
        except TimeoutError:
            return False


def rows(requests):
    """What the call wrote toward the chat, flattened in arrival order:
    capture transcript lines, chat rows (live-rows, completions) and the
    hand-over requests (messages)."""
    out = []
    for r in requests:
        body, path = r.get("body"), r["path"]
        if not isinstance(body, dict):
            continue
        if path.endswith("/lines"):
            for line in body.get("lines") or ():
                out.append(dict(t=r["t"], kind="capture_line", role=line.get("role"), item_id=line.get("item_id"),
                                text=line.get("text"), interrupted=bool(line.get("interrupted")),
                                call_id=(line.get("live_ask") or {}).get("call_id")))
        elif path.endswith("/live-rows"):
            for row in body.get("rows") or ():
                if "completion" in row:
                    c = row["completion"]
                    out.append(dict(t=r["t"], kind="completion", call_id=c.get("call_id"),
                                    user_message_id=c.get("user_message_id"), request=c.get("request"),
                                    text=c.get("answer")))
                else:
                    out.append(dict(t=r["t"], kind="live_row", role=row.get("role"), item_id=row.get("item_id"),
                                    text=row.get("text"), interrupted=bool(row.get("interrupted"))))
        elif path == "/api/parley/messages":
            ask = body.get("live_ask") or {}
            out.append(dict(t=r["t"], kind="message", origin=body.get("origin"), call_id=ask.get("call_id"),
                            user_message_id=body.get("user_message_id"), request=ask.get("request"),
                            text=body.get("text")))
    return out
