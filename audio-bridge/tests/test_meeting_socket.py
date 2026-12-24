"""Meeting reconnects against a local voice server with a single conversation slot."""
import json
from pathlib import Path

import aiohttp
from aiohttp import web
import pytest

from test_live_voice import until
from fake_realtime import FakeProxy, FakeRealtimeServer
from fakes import serve
import signaling


class SingleConversation(FakeRealtimeServer):
    busy = 0
    residual = 0

    async def _handle(self, request):
        if self.ws is not None or self.residual:
            self.busy += 1
            if self.residual:
                self.residual -= 1
            return web.Response(status=503)
        return await super()._handle(request)


@pytest.mark.asyncio
@pytest.mark.parametrize("same, residual", [(True, 0), (True, 2), (False, 0)])
async def test_meeting_ownership(monkeypatch, same, residual):
    server = SingleConversation()
    trace = Path(__file__).parent / "sage2/traces/granted_call.realtime.jsonl"
    server.trace = list(map(json.loads, trace.read_text().splitlines()))
    proxy = FakeProxy()

    def routes(app):
        app.router.add_get("/meeting", signaling.handle_meeting)

    start = dict(type="start", mode="live", meeting="Atlas", capture_id="cap_123_abcdef",
                 chat_id="chat-1", liveCallSave="off", muted=False)
    async with serve(server.routes) as upstream, serve(proxy.routes) as backend, serve(routes) as bridge:
        monkeypatch.setenv("PARLEY_LIVE_URL", upstream + "/v1/realtime")
        monkeypatch.setattr(signaling, "_PROXY_URL", backend)
        async with (aiohttp.ClientSession() as http,
                    http.ws_connect(bridge + "/meeting") as old,
                    http.ws_connect(bridge + "/meeting") as new):
            await old.send_json(start)
            assert (await old.receive_json(timeout=3))["type"] == "ready"
            if not same:
                await new.send_json(dict(start, capture_id="cap_456_abcdef"))
                await until(lambda: server.busy)
                await old.send_bytes(bytes(960))
                await until(lambda: len(server.audio) == 960)
                assert server.busy == 1
                return

            # Leave the last transcript pending without sage.reply.done.
            await server.say("Before", b"")
            await server.say("Pending", b"", item_id="last", response_id="resp_2")
            # Wait for a later event on the same stream to prove both arrived.
            await server.send("sage.reply.done", reply_id="item_asst_1", reason="completed", text="Before")
            await until(lambda: proxy.live_rows and proxy.meeting_posts)
            server.residual = residual
            await new.send_json(start)
            close = await old.receive(timeout=2)
            assert close.type == aiohttp.WSMsgType.CLOSE and close.data == 1000
            assert (await new.receive_json(timeout=1))["type"] == "ready"
            assert server.busy == residual
            await until(lambda: len(server.text_items(server.on_connection(2))) == 3)
            items = server.text_items(server.on_connection(2))
            assert [i["content"][0]["text"] for i in items[:2]] == ["Before", "Pending"]
            # The new server conversation can reuse the first item id.
            await server.say("After", b"")
            await server.send("sage.reply.done", reply_id="item_asst_1", reason="completed", text="After")
            await until(lambda: len(proxy.live_rows) >= 3 and len(proxy.meeting_posts) >= 3)
            assert [row["text"] for row in proxy.live_rows] == ["Before", "Pending", "After"]
            assert [line["text"] for p in proxy.meeting_posts for line in p["lines"]] == ["Before", "Pending", "After"]
