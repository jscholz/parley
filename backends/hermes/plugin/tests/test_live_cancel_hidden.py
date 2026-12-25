"""A live call's stop for a hand-over it withdrew is not conversation.

The audio bridge stops the agent's turn for a withdrawn hand-over with the
agent's own ``/stop`` command, posted like any message but tagged
``metadata.origin = "live_cancel"``. Neither that message nor the agent's reply
to it ("⚡ Stopped. …") becomes a chat row: the decision is
parley_message_filters' (``HIDDEN_ORIGINS``). The reply is attributed through
``reply_to``: hermes answers a command with ``reply_to`` = the id of the event
it answers, which the turn lifecycle maps back to the Parley message. A ``/stop``
the user types carries no origin and stays exactly as before."""
from __future__ import annotations

import asyncio
import os
import sys
from unittest import mock

import pytest

from .. import parley_message_filters as mf

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_user_message_broadcast import _FakeRequest, _load_plugin, _make_adapter  # noqa: E402

STOPPED = "⚡ Stopped. You can continue this session."


@pytest.fixture(scope="module")
def plugin():
    return _load_plugin()


@pytest.fixture(autouse=True)
def _fresh_rules():
    mf._reset_for_tests()
    mf.set_user_patterns([])
    yield
    mf._reset_for_tests()


class _Buffer:
    def __init__(self):
        self.opened = []

    def open_turn(self, **kwargs):
        self.opened.append(kwargs)

    def close_turn(self, chat_id):
        return None


def _adapter(plugin):
    adapter = _make_adapter(plugin)
    adapter._turn_buffer = _Buffer()
    sent = []

    async def capture(env):
        sent.append(dict(env))
        return True

    adapter._safe_send_envelope = capture
    adapter._check_http_auth = lambda req: True
    return adapter, sent


async def _post(plugin, adapter, text, umid, origin=None):
    route = plugin.parley_route_responses
    body = {"conversation": "chat-1", "input": text, "stream": True,
            "metadata": {"user_message_id": umid, **({"origin": origin} if origin else {})}}
    with mock.patch.object(route, "_handle_streaming", mock.AsyncMock()), \
            mock.patch.object(route, "_handle_blocking", mock.AsyncMock()):
        await route.handle_responses(adapter, _FakeRequest(body))
    # What _dispatch_message does before handing the event to hermes.
    adapter._lifecycle.remember_event(f"evt-{umid}", umid)


def test_the_origin_alone_hides_a_line_for_either_role():
    for role in ("user", "assistant"):
        assert mf.classify("/stop", role, origin="live_cancel") == "hide"
        assert mf.classify(STOPPED, role, origin="live_cancel") == "hide"
        assert mf.classify("/stop", role) == "show"
        assert mf.classify(STOPPED, role, origin="live_ask") == "show"


def test_the_bridges_stop_and_its_reply_make_no_row(plugin):
    adapter, sent = _adapter(plugin)
    asyncio.run(_post(plugin, adapter, "/stop", "umsg_stop", origin="live_cancel"))
    assert [e for e in sent if e["type"] == "user_message"] == [], "no bubble on any device"
    assert adapter._turn_buffer.opened == [], "no in-flight row for a reload to replay"
    res = asyncio.run(adapter.send("chat-1", STOPPED, reply_to="evt-umsg_stop"))
    assert res.success and sent == [], "the agent's reply to it never becomes an envelope"
    # The withdrawn turn's own output still flows (it is not a reply to the stop).
    asyncio.run(adapter.send("chat-1", "Partial answer.", reply_to=None))
    assert [e["type"] for e in sent] == ["reply_delta", "reply_final"]


def test_a_stop_the_user_types_stays_visible_with_its_reply(plugin):
    adapter, sent = _adapter(plugin)
    asyncio.run(_post(plugin, adapter, "/stop", "umsg_typed"))
    users = [e for e in sent if e["type"] == "user_message"]
    assert [(u["text"], u["message_id"], "origin" in u) for u in users] == [("/stop", "umsg_typed", False)]
    assert [b["user_message_id"] for b in adapter._turn_buffer.opened] == ["umsg_typed"]
    sent.clear()
    asyncio.run(adapter.send("chat-1", STOPPED, reply_to="evt-umsg_typed"))
    assert [e["type"] for e in sent] == ["reply_delta", "reply_final"] and sent[0]["text"] == STOPPED


def test_a_reply_to_an_unknown_event_is_shown(plugin):
    adapter, sent = _adapter(plugin)
    asyncio.run(_post(plugin, adapter, "/stop", "umsg_stop", origin="live_cancel"))
    asyncio.run(adapter.send("chat-1", STOPPED, reply_to="evt-someone-else"))
    assert [e["type"] for e in sent] == ["reply_delta", "reply_final"]
