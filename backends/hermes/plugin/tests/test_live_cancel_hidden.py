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

    def close_turn(self, chat_id, user_message_id=None):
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
    """POST one message; hermes' event for it is ``evt-<umid>``, mapped (as
    _dispatch_message maps it) to the id the plugin dispatched it under."""
    route = plugin.parley_route_responses
    body = {"conversation": "chat-1", "input": text, "stream": True,
            "metadata": {"user_message_id": umid, **({"origin": origin} if origin else {})}}
    dispatched = []

    async def dispatch(*, chat_id, text, attachments=None, user_message_id=""):
        dispatched.append(user_message_id)

    with mock.patch.object(route, "_handle_streaming", mock.AsyncMock()), \
            mock.patch.object(route, "_handle_blocking", mock.AsyncMock()), \
            mock.patch.object(route.web, "StreamResponse", _Stream, create=True), \
            mock.patch.object(adapter, "_dispatch_message", dispatch, create=True):
        await route.handle_responses(adapter, _FakeRequest(body))
        await asyncio.sleep(0)  # a hidden stop dispatches from a task
    # Each post is its own hermes event: evt-<umid>, then evt-<umid>-2, … for a reused id.
    event, n = f"evt-{umid}", 1
    while adapter._lifecycle.user_message_id_for_event_id(event):
        n += 1
        event = f"evt-{umid}-{n}"
    adapter._lifecycle.remember_event(event, dispatched[0] if dispatched else umid)
    return event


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


# ── the hidden stop beside a REAL streaming turn (review defect 1) ────

class _Stream:
    """Stands in for aiohttp's StreamResponse (the repo conftest stubs aiohttp.web
    without one): the REAL _handle_streaming writes its SSE frames here."""

    def __init__(self, status=200, headers=None):
        self.status, self.frames, self.ended = status, [], False

    async def prepare(self, request):
        return self

    async def write(self, data):
        self.frames.append(data.decode())

    async def write_eof(self):
        self.ended = True

    def text(self):
        return "".join(self.frames)


def _live_adapter(plugin):
    from ..parley_turn_buffer import TurnBuffer
    adapter, sent = _adapter(plugin)
    adapter._turn_buffer = TurnBuffer()
    dispatched = []

    async def dispatch(*, chat_id, text, attachments=None, user_message_id=""):
        dispatched.append((text, user_message_id))
        adapter._lifecycle.remember_event(f"evt-{user_message_id}", user_message_id)
    adapter._dispatch_message = dispatch
    return adapter, sent, dispatched


def _body(text, umid, origin=None, **extra):
    return {"conversation": "chat-1", "input": text, "stream": True,
            "metadata": {"user_message_id": umid, **({"origin": origin} if origin else {})}, **extra}


def test_a_hidden_stop_leaves_the_running_turn_alone_and_ends_at_once(plugin, monkeypatch):
    route = plugin.parley_route_responses
    monkeypatch.setattr(route, "_TURN_TIMEOUT_S", 3)
    monkeypatch.setattr(route.web, "StreamResponse", _Stream, raising=False)

    async def run():
        adapter, sent, dispatched = _live_adapter(plugin)
        turn = asyncio.ensure_future(route.handle_responses(adapter, _FakeRequest(_body("Look it up", "umsg_1", "live_ask"))))
        for _ in range(200):
            if "chat-1" in adapter._turn_queues and dispatched:
                break
            await asyncio.sleep(0.01)
        queue = adapter._turn_queues["chat-1"]
        reserved = dict(adapter._response_message_ids)
        assert reserved and adapter._turn_buffer.active_for_chat("chat-1").user_message_id == "umsg_1"
        stop = await asyncio.wait_for(route.handle_responses(adapter, _FakeRequest(_body("/stop", "umsg_stop", "live_cancel"))), 2)
        assert stop.ended and "response.incomplete" in stop.text() and "turn timed out" not in stop.text()
        for _ in range(100):
            if any(t == "/stop" for t, _ in dispatched):
                break
            await asyncio.sleep(0.01)
        assert [t for t, _ in dispatched].count("/stop") == 1, "the stop still reaches the agent"
        assert ("/stop", "umsg_stop") not in dispatched, "under an id of its own, not the caller's"
        # Nothing of the running turn was touched.
        assert adapter._turn_queues["chat-1"] is queue
        assert adapter._response_message_ids == reserved
        assert adapter._turn_buffer.active_for_chat("chat-1").user_message_id == "umsg_1"
        # The running turn still ends normally through its own queue.
        queue.put_nowait({"type": "turn_end", "user_message_id": "umsg_1", "outcome": "cancelled"})
        first = await asyncio.wait_for(turn, 2)
        assert "response.incomplete" in first.text() and "turn timed out" not in first.text()
        assert "chat-1" not in adapter._turn_queues

    asyncio.run(run())


# ── the origin is honoured for exactly the stop command (review defect 2) ──

@pytest.mark.parametrize("text,extra", [("/reset", {}), ("Book the table", {}), ("/stop now", {}),
                                        ("/stop", {"attachments": [{"type": "image", "content": "data:,"}]})])
def test_live_cancel_is_honoured_only_for_a_bare_stop(plugin, text, extra):
    adapter, sent = _adapter(plugin)
    route = plugin.parley_route_responses
    body = dict(_body(text, "umsg_x", "live_cancel"), **extra)
    with mock.patch.object(route, "_handle_streaming", mock.AsyncMock()), \
            mock.patch.object(route, "_handle_blocking", mock.AsyncMock()), \
            mock.patch.object(adapter, "_materialize_attachments", lambda *a, **k: ([], [], "text"), create=True):
        asyncio.run(route.handle_responses(adapter, _FakeRequest(body)))
    users = [e for e in sent if e["type"] == "user_message"]
    assert len(users) == 1 and "origin" not in users[0], "shown, and not tagged live_cancel"
    adapter._lifecycle.remember_event("evt-x", "umsg_x")
    sent.clear()
    asyncio.run(adapter.send("chat-1", STOPPED, reply_to="evt-x"))
    assert [e["type"] for e in sent] == ["reply_delta", "reply_final"]


def test_a_stop_cannot_take_over_another_messages_origin(plugin):
    adapter, sent = _adapter(plugin)
    asyncio.run(_post(plugin, adapter, "Look it up", "umsg_1", origin="live_ask"))
    asyncio.run(_post(plugin, adapter, "/stop", "umsg_1", origin="live_cancel"))
    sent.clear()
    asyncio.run(adapter.send("chat-1", "Booked.", reply_to="evt-umsg_1"))
    assert [e["type"] for e in sent] == ["reply_delta", "reply_final"], "the real turn's answer stays visible"


def test_other_origins_are_not_run_through_the_user_text_rules(plugin):
    adapter, sent = _adapter(plugin)
    asyncio.run(_post(plugin, adapter, "[OUT-OF-BAND USER MESSAGE] look it up", "umsg_p", origin="live_ask"))
    assert [e["message_id"] for e in sent if e["type"] == "user_message"] == ["umsg_p"]


def test_a_stop_cannot_retag_an_ordinary_message(plugin):
    adapter, sent = _adapter(plugin)
    asyncio.run(_post(plugin, adapter, "Look it up", "umsg_2"))
    asyncio.run(_post(plugin, adapter, "/stop", "umsg_2", origin="live_cancel"))
    sent.clear()
    asyncio.run(adapter.send("chat-1", "Here it is.", reply_to="evt-umsg_2"))
    assert [e["type"] for e in sent] == ["reply_delta", "reply_final"]


def test_a_hidden_stop_registers_nothing_under_the_callers_id(plugin):
    """Posted first, a hidden stop must not pre-claim an id a later message uses."""
    adapter, sent = _adapter(plugin)
    asyncio.run(_post(plugin, adapter, "/stop", "umsg_x", origin="live_cancel"))
    event = asyncio.run(_post(plugin, adapter, "/reset", "umsg_x"))
    sent.clear()
    asyncio.run(adapter.send("chat-1", "Session reset.", reply_to=event))
    assert [e["type"] for e in sent] == ["reply_delta", "reply_final"]
