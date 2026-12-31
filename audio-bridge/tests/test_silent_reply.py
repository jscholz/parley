"""A hand-over the agent answers with its "no reply needed" token ("[SILENT]",
"NO_REPLY") is not an answer: the token is never spoken or handed to the speech
model as the reply. The plugin hides such lines before they become envelopes
(message filter "silent-reply"); this guards the call if one arrives anyway."""
import asyncio
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import agent_turn  # noqa: E402
from agent_turn import AgentTurns, is_silent_reply  # noqa: E402
from fake_realtime import FakeProxy, FakeRealtimeServer  # noqa: E402
from fakes import serve  # noqa: E402
from test_live_voice import live_call, until  # noqa: E402

CHAT = "chat-1"


def test_only_the_whole_token_is_a_silent_reply():
    for text in ("[SILENT]", "  [SILENT]\n", "[ SILENT ]", "[silent]", "\u200b[SILENT]", "NO_REPLY", " NO_REPLY \n"):
        assert is_silent_reply(text), repr(text)
    for text in ("", "Done. [SILENT]", "[SILENT] nothing new", "I stayed [SILENT] on purpose.", "SILENT", None):
        assert not is_silent_reply(text), repr(text)


async def _turn(proxy, umid, text):
    await proxy.push(type="turn_start", chat_id=CHAT, turn_id="t1", user_message_id=umid)
    await proxy.push(type="reply_delta", chat_id=CHAT, message_id="m1", text=text, user_message_id=umid)
    await proxy.push(type="reply_final", chat_id=CHAT, message_id="m1", user_message_id=umid)
    await proxy.push(type="turn_end", chat_id=CHAT, turn_id="t1", user_message_id=umid,
                     outcome="success", replied=True, active_turns=0)


@pytest.mark.asyncio
async def test_a_silent_answer_is_no_reply_and_a_reply_mentioning_the_token_is_kept():
    proxy = FakeProxy()
    async with serve(proxy.routes) as base:
        agent = AgentTurns(base, CHAT)
        task = asyncio.create_task(agent.run())
        try:
            ask = asyncio.create_task(agent.ask("Anything new?", 5))
            await asyncio.wait_for(proxy.posted.wait(), 3)
            await _turn(proxy, proxy.posts[0]["user_message_id"], "  [SILENT]\n")
            reply = await ask
            assert (reply.ok, reply.text) == (False, "")
            assert reply.as_tool_output() == {"error": "the agent chose not to reply"}
            assert "SILENT" not in json.dumps(reply.as_tool_output())

            proxy.posted.clear()
            ask = asyncio.create_task(agent.ask("Explain the token", 5))
            await asyncio.wait_for(proxy.posted.wait(), 3)
            await _turn(proxy, proxy.posts[-1]["user_message_id"], "I answer [SILENT] when nothing is needed.")
            reply = await ask
            assert (reply.ok, reply.text) == (True, "I answer [SILENT] when nothing is needed.")
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_a_live_call_never_hands_the_token_to_the_speech_model(monkeypatch):
    monkeypatch.setattr(agent_turn, "QUIET_AFTER_REPLY_S", 0.15)
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with live_call(server, proxy) as call:
        await server.call_function("ask_agent", {"request": "Anything to add?"})
        await asyncio.wait_for(proxy.posted.wait(), 3)
        await _turn(proxy, proxy.posts[0]["user_message_id"], "[SILENT]")
        await until(lambda: server.sent("conversation.item.create"))
        out = json.loads(server.sent("conversation.item.create")[0]["item"]["output"])
        assert out == {"error": "the agent chose not to reply"}
        assert not any("SILENT" in json.dumps(e) for e in server.events)
        assert [e["state"] for e in call.of("live-delegation")] == ["started", "failed"]
