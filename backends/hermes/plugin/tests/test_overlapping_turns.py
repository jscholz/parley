"""A message posted while another turn in the same chat is still running.

Until 2026-12-26 such a message took the running turn's request slot: the
running turn's stream never heard its own end and closed 120 s later with
``response.error "turn timed out"``, addressed by the proxy to the stopped
turn. The handling now follows what hermes does (parley_midturn):

* a slash command (/stop, /approve, /steer …) is answered inline by hermes
  (gateway/platforms/base.py ``_handle_message_while_active`` →
  base_session_command / ``_dispatch_inline_reply``): no turn of its own, its
  reply anchored on its event. Its request ends at once and touches nothing of
  the running turn; the running turn's stream ends on its own end (cancelled
  for /stop).
* ordinary text is folded into the running turn (redirect / steer, acked at
  most every 30 s) or queued (gateway/run_busy.py). The displaced stream ends
  at once (``superseded``); the new request ends on its own reply or turn end,
  or — never having started a turn — when the chat goes idle (``absorbed``).

The fake gateway below reproduces hermes' real sequences, including the ones
that make naive attribution wrong:
  - /stop: the agent is interrupted, the reply sent inline, THEN the task is
    cancelled (run_busy._busy_stop_command, base_session_command).
  - redirect: the running turn's final reply is re-anchored on the
    redirecting event (run_busy._redirect_active_turn).
  - refused redirect: the follow-up is drained in-band; its
    on_processing_complete fires BEFORE its answer, which the enclosing task
    then sends anchored on the ENCLOSING event (run_turn.py
    _run_agent_queued_followup, base.py _process_message_background).
  - session authority: the follow-up runs on a drain task spawned inside the
    first turn (inheriting its reply context); its answer and its complete
    come from a separate observer task, anchored on its own event
    (session_ingress.dispatch_shared_busy, session_producer_lifecycle).
"""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import json
import os
import sys
import types
from enum import Enum

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_user_message_broadcast import _FakeRequest, _load_plugin, _make_adapter  # noqa: E402
from .test_live_cancel_hidden import _Stream  # noqa: E402

STOPPED = "⚡ Stopped. You can continue this session."
REDIRECTED = "↪ Redirected current run. I'll adjust using your correction."
INTERRUPTING = "⚡ Interrupting current task. I'll respond to your message shortly."
CHAT = "chat-1"


class _Outcome(Enum):
    SUCCESS = "success"
    FAILURE = "failure"
    CANCELLED = "cancelled"


@pytest.fixture(scope="module")
def plugin():
    return _load_plugin()


def _event(umid, text=""):
    return types.SimpleNamespace(text=text, message_id=f"evt-{umid}",
                                 source=types.SimpleNamespace(chat_id=CHAT), metadata={})


class _Gateway:
    """One chat's worth of hermes. ``mode``: 'redirect' (interrupt mode,
    redirect accepted), 'interrupt' (redirect refused → queue + interrupt,
    in-band drain), 'authority' (shared-runtime FIFO, drain task)."""

    def __init__(self, adapter, *, mode="redirect", ack=True):
        self.a, self.mode, self.ack = adapter, mode, ack
        self.running = None          # (task, event)
        self.gates = {}              # event id -> future resolved with the reply text
        self.anchor = {}             # running event id -> event its final reply quotes
        self.pending = None

    def gate(self, umid):
        return self.gates.setdefault(f"evt-{umid}", asyncio.get_running_loop().create_future())

    def finish(self, umid, reply):
        self.gate(umid).set_result(reply)

    async def handle(self, event):
        a = self.a
        if self.running is None:
            self.running = (asyncio.ensure_future(self._turn(event)), event)
            return
        task, running = self.running
        if event.text.startswith("/"):
            if event.text == "/stop":
                # _busy_stop_command interrupts the agent, the reply is sent
                # inline, then cancel_session_processing cancels the task.
                g = self.gate(running.message_id[4:])
                if not g.done():
                    g.set_result("__interrupted__")
                await a.send(CHAT, STOPPED, reply_to=event.message_id)
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            else:
                await a.send(CHAT, f"ok {event.text}", reply_to=event.message_id)
            return
        if self.mode == "redirect":
            self.anchor[running.message_id] = event.message_id
            if self.ack:
                await a.send(CHAT, REDIRECTED, reply_to=event.message_id)
            return
        if self.mode == "interrupt":
            self.pending = event
            if self.ack:
                await a.send(CHAT, INTERRUPTING, reply_to=event.message_id)
            g = self.gate(running.message_id[4:])
            if not g.done():
                g.set_result(None)
            return
        # authority: committed to the FIFO; observed by its own task.
        self.pending = event

    async def _turn(self, event):
        a = self.a
        await a.on_processing_start(event)
        drain = None
        if self.mode == "authority":
            # admit_message spawns the session drain from inside this turn.
            drain = asyncio.ensure_future(self._drain())
        try:
            reply = await self.gate(event.message_id[4:])
            if reply == "__interrupted__":
                await asyncio.Event().wait()  # until cancelled
            if self.mode == "interrupt" and self.pending is not None:
                follow, self.pending = self.pending, None
                await a.on_processing_start(follow)
                answer = await self.gate(follow.message_id[4:])
                await a.on_processing_complete(follow, _Outcome.SUCCESS)
                # The enclosing task sends the follow-up's answer, anchored on itself.
                await a.send(CHAT, answer, reply_to=event.message_id)
            elif reply:
                await a.send(CHAT, reply, reply_to=self.anchor.get(event.message_id, event.message_id))
        except asyncio.CancelledError:
            await a.on_processing_complete(event, _Outcome.CANCELLED)
            self.running = None
            raise
        await a.on_processing_complete(event, _Outcome.SUCCESS)
        self.running = None

    async def _drain(self):
        a = self.a
        while self.running is not None:
            await asyncio.sleep(0.01)
        if self.pending is None:
            return
        follow, self.pending = self.pending, None
        await a.on_processing_start(follow)          # on the drain task

        async def observe():                         # its own task, no turn context
            answer = await self.gate(follow.message_id[4:])
            await a.send(CHAT, answer, reply_to=follow.message_id)
            await a.on_processing_complete(follow, _Outcome.SUCCESS)
        # dispatch_shared_busy's observer was created by the dispatching task,
        # outside any turn: a fresh context.
        await asyncio.get_running_loop().create_task(observe(), context=contextvars.Context())
        # The drain task's context still lists the finished turns: a send from
        # it now must not be attributed to them.
        await a.send(CHAT, "drain notice", reply_to=None)


def _rig(plugin, monkeypatch, **gateway_kw):
    from ..parley_turn_buffer import TurnBuffer
    route = plugin.parley_route_responses
    monkeypatch.setattr(route, "_TURN_TIMEOUT_S", 3)
    monkeypatch.setattr(route.web, "StreamResponse", _Stream, raising=False)
    adapter = _make_adapter(plugin)
    adapter._turn_buffer = TurnBuffer()
    adapter._parley_db = None
    adapter._push_dispatcher = None
    adapter._check_http_auth = lambda req: True
    published, recorded, linker_opens = [], [], []
    events_mod = sys.modules[type(adapter).__module__ + ".parley_route_events"]
    monkeypatch.setattr(events_mod, "publish_out_of_turn", lambda _a, env: published.append(dict(env)) or True)
    from .. import parley_turn_linker as linker

    async def open_watermark(_a, chat_id, turn_id, *, user_text=None):
        linker_opens.append(turn_id)
    monkeypatch.setattr(linker, "open_turn_watermark", open_watermark)
    adapter._record_envelope_writethrough = lambda env, t, u="": recorded.append((dict(env), u))
    gw = _Gateway(adapter, **gateway_kw)

    async def dispatch(*, chat_id, text, attachments=None, user_message_id=""):
        ev = _event(user_message_id, text)
        adapter._lifecycle.remember_event(ev.message_id, user_message_id)
        await gw.handle(ev)
    adapter._dispatch_message = dispatch
    rig = types.SimpleNamespace(adapter=adapter, gw=gw, published=published, recorded=recorded,
                                linker_opens=linker_opens)
    return rig


def _post(plugin, rig, text, umid):
    body = {"conversation": CHAT, "input": text, "stream": True, "metadata": {"user_message_id": umid}}
    return asyncio.ensure_future(plugin.parley_route_responses.handle_responses(rig.adapter, _FakeRequest(body)))


async def _until(pred, timeout=2.0):
    for _ in range(int(timeout / 0.01)):
        if pred():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition not reached")


def _events(stream):
    out = []
    for frame in stream.frames:
        head, _, data = frame.partition("\ndata: ")
        out.append((head.removeprefix("event: "), json.loads(data)))
    return out


def _text(stream):
    return "".join(d.get("delta", "") for e, d in _events(stream) if e == "response.output_text.delta")


def _terminal(stream):
    ends = [(e, d) for e, d in _events(stream)
            if e in ("response.completed", "response.incomplete", "response.error")]
    assert len(ends) == 1, f"exactly one terminal event, got {ends} in {stream.frames}"
    return ends[0]


def _reason(stream):
    event, data = _terminal(stream)
    assert event == "response.incomplete", (event, data)
    details = data["response"]["incomplete_details"]
    return details.get("outcome") or details.get("reason")


def _item_id(stream):
    ids = {d["item_id"] for e, d in _events(stream) if e == "response.output_text.delta"}
    assert len(ids) == 1
    return ids.pop()


def _inflight(plugin, rig):
    active, envs = plugin.parley_route_items.resolve_inflight(rig.adapter, CHAT)
    return active, [e["message_id"] for e in envs if e["type"] == "user_message"]


def _replies(rig):
    return [(e["text"], e.get("user_message_id")) for e in rig.published if e["type"] == "reply_delta"]


def _clean(plugin, rig):
    assert CHAT not in rig.adapter._turn_queues
    assert _inflight(plugin, rig) == (False, [])
    assert rig.adapter._response_message_ids == {}


async def _start_turn(plugin, rig, text="Look it up", umid="umsg_a"):
    first = _post(plugin, rig, text, umid)
    await _until(lambda: rig.gw.running is not None)
    return first


# ── /stop typed while a turn runs ─────────────────────────────────────

def test_stop_ends_the_running_stream_as_cancelled_and_touches_nothing_of_it(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch)
        first = await _start_turn(plugin, rig)
        await rig.adapter._safe_send_envelope({"type": "tool_call", "chat_id": CHAT, "call_id": "call_1",
                                               "tool_name": "web_search", "args": {}})
        reserved = dict(rig.adapter._response_message_ids)
        stop = await asyncio.wait_for(_post(plugin, rig, "/stop", "umsg_stop"), 2)
        # The command's own stream ends at once, quietly; its reply rides the
        # event channel, attributed to the command, under an id of its own.
        assert _reason(stop) == "command" and stop.ended
        assert _replies(rig) == [(STOPPED, "umsg_stop")]
        stopped = next(e for e in rig.published if e["type"] == "reply_delta")
        assert stopped["message_id"] not in reserved.values()
        # The stopped turn's stream ends promptly as cancelled.
        a = await asyncio.wait_for(first, 1)
        assert _reason(a) == "cancelled" and "turn timed out" not in a.text() and STOPPED not in a.text()
        assert any(e == "response.output_item.added" for e, _ in _events(a)), "its tool event stayed on it"
        ends = [e for e in rig.published if e["type"] == "turn_end"]
        assert [(e["user_message_id"], e["outcome"], e["replied"]) for e in ends] == [("umsg_a", "cancelled", False)]
        assert rig.linker_opens == ["umsg_a"], "the command opened no linker window"
        _clean(plugin, rig)

    asyncio.run(run())


def test_while_a_command_is_answered_the_running_turn_keeps_its_state(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch)
        first = await _start_turn(plugin, rig)
        reserved = dict(rig.adapter._response_message_ids)
        queue = rig.adapter._turn_queues[CHAT]
        approve = await asyncio.wait_for(_post(plugin, rig, "/approve", "umsg_ok"), 2)
        assert _reason(approve) == "command"
        assert rig.adapter._turn_queues[CHAT] is queue and rig.adapter._response_message_ids == reserved
        assert _inflight(plugin, rig) == (True, ["umsg_a"])
        rig.gw.finish("umsg_a", "Done.")
        a = await asyncio.wait_for(first, 1)
        assert _terminal(a)[0] == "response.completed" and _text(a) == "Done."
        assert _item_id(a) == reserved[CHAT], "the reply kept the turn's reserved id"
        assert _replies(rig) == [("ok /approve", "umsg_ok")]
        _clean(plugin, rig)

    asyncio.run(run())


# ── ordinary text while a turn runs: redirect (hermes' default) ──────

def test_a_correction_ends_the_displaced_stream_at_once_and_its_ack_answers_it(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch)
        first = await _start_turn(plugin, rig, "Book a table for Monday")
        second = await asyncio.wait_for(_post(plugin, rig, "Actually Tuesday", "umsg_b"), 2)
        a = await asyncio.wait_for(first, 1)
        assert _reason(a) == "superseded" and "turn timed out" not in a.text()
        assert _terminal(second)[0] == "response.completed" and _text(second) == REDIRECTED
        # The running turn's prompt stays in flight; no window/entry for B yet.
        assert _inflight(plugin, rig) == (True, ["umsg_a"])
        assert rig.linker_opens == ["umsg_a"]
        rig.gw.finish("umsg_a", "Booked for Tuesday.")
        await _until(lambda: rig.gw.running is None)
        # The final reply (re-anchored on B by hermes) belongs to the running turn.
        assert _replies(rig) == [("Booked for Tuesday.", "umsg_a")]
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_folded_correction_without_an_ack_ends_when_the_turn_ends(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch, ack=False)
        first = await _start_turn(plugin, rig, "Book a table for Monday")
        second = _post(plugin, rig, "Actually Tuesday", "umsg_b")
        await asyncio.wait_for(first, 1)
        await asyncio.sleep(0.05)
        assert not second.done(), "nothing has answered it yet"
        await rig.adapter._safe_send_envelope({"type": "tool_call", "chat_id": CHAT, "call_id": "call_9",
                                               "tool_name": "web_search", "args": {}})
        rig.gw.finish("umsg_a", "Booked for Tuesday.")
        b = await asyncio.wait_for(second, 1)
        assert _reason(b) == "absorbed" and _text(b) == "" and "turn timed out" not in b.text()
        assert not any(e == "response.output_item.added" for e, _ in _events(b)), \
            "the running turn's tool event never rides an unstarted request"
        _clean(plugin, rig)

    asyncio.run(run())


# ── redirect refused → interrupt + in-band follow-up ─────────────────

def test_an_in_band_follow_ups_answer_is_attributed_to_it(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch, mode="interrupt", ack=False)
        first = await _start_turn(plugin, rig, "Summarise the thread")
        second = _post(plugin, rig, "No, the other one", "umsg_b")
        a = await asyncio.wait_for(first, 1)
        assert _reason(a) == "superseded"
        await _until(lambda: "evt-umsg_b" in rig.gw.gates)
        assert _inflight(plugin, rig) == (True, ["umsg_b"]), "its entry opened when its turn started"
        assert rig.linker_opens == ["umsg_a", "umsg_b"]
        rig.gw.finish("umsg_b", "Here is the other one.")
        b = await asyncio.wait_for(second, 1)
        # Its complete precedes its answer (hermes' order): its stream ends on it.
        assert _reason(b) == "success"
        await _until(lambda: rig.gw.running is None)
        assert _replies(rig) == [("Here is the other one.", "umsg_b")], \
            "sent from the enclosing task, still the follow-up's answer"
        ends = {e["user_message_id"]: e["replied"] for e in rig.published if e["type"] == "turn_end"}
        assert ends == {"umsg_b": False, "umsg_a": True}
        _clean(plugin, rig)

    asyncio.run(run())


def test_an_interrupt_ack_answers_the_follow_ups_request(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch, mode="interrupt")
        first = await _start_turn(plugin, rig, "Summarise the thread")
        second = await asyncio.wait_for(_post(plugin, rig, "No, the other one", "umsg_b"), 2)
        assert _text(second) == INTERRUPTING
        assert _reason(await asyncio.wait_for(first, 1)) == "superseded"
        await _until(lambda: "evt-umsg_b" in rig.gw.gates)
        rig.gw.finish("umsg_b", "Here is the other one.")
        await _until(lambda: rig.gw.running is None)
        assert _replies(rig) == [("Here is the other one.", "umsg_b")]
        _clean(plugin, rig)

    asyncio.run(run())


# ── session authority: the follow-up runs on the drain task ──────────

def test_a_queued_follow_up_under_the_session_authority(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch, mode="authority")
        first = await _start_turn(plugin, rig, "Summarise the thread")
        second = _post(plugin, rig, "Then the next one", "umsg_b")
        assert _reason(await asyncio.wait_for(first, 1)) == "superseded"
        rig.gw.finish("umsg_a", "Summary.")
        # Nothing names B before the chat goes idle: its stream ends cleanly.
        b = await asyncio.wait_for(second, 1)
        assert _reason(b) == "absorbed" and "turn timed out" not in b.text()
        await _until(lambda: "evt-umsg_b" in rig.gw.gates)
        assert _inflight(plugin, rig) == (True, ["umsg_b"])
        rig.gw.finish("umsg_b", "Next one.")
        await _until(lambda: any(t == "drain notice" for t, _ in _replies(rig)))
        assert _replies(rig) == [("Summary.", "umsg_a"), ("Next one.", "umsg_b"), ("drain notice", None)], \
            "the drain task's stale reply context attributes nothing"
        _clean(plugin, rig)

    asyncio.run(run())


# ── the ordinary single turn is unchanged ────────────────────────────

def test_a_single_turn_streams_and_records_as_before(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch)
        first = await _start_turn(plugin, rig, "Hello")
        assert _inflight(plugin, rig) == (True, ["umsg_a"])
        rig.gw.finish("umsg_a", "Hi there.")
        a = await asyncio.wait_for(first, 1)
        assert _terminal(a)[0] == "response.completed" and _text(a) == "Hi there."
        rows = [(e["type"], e.get("message_id"), e.get("user_message_id"), u) for e, u in rig.recorded]
        mid = _item_id(a)
        assert rows == [("user_message", "umsg_a", None, ""),
                        ("reply_delta", mid, "umsg_a", ""),
                        ("reply_final", mid, "umsg_a", "umsg_a")]
        await _until(lambda: rig.gw.running is None)
        ends = [e for e in rig.published if e["type"] == "turn_end"]
        assert [(e["outcome"], e["replied"]) for e in ends] == [("success", True)]
        _clean(plugin, rig)

    asyncio.run(run())


# ── every exit path frees the slot ───────────────────────────────────

class _Blocker:
    def __init__(self):
        self.reached = asyncio.Event()

    async def block(self, *a, **k):
        self.reached.set()
        await asyncio.Event().wait()


@pytest.mark.parametrize("where", ["user_message", "linker", "prepare", "stream"])
def test_a_client_gone_at_any_await_leaves_nothing_behind(plugin, monkeypatch, where):
    async def run():
        rig = _rig(plugin, monkeypatch)
        blocker = _Blocker()
        if where == "user_message":
            real = rig.adapter._safe_send_envelope

            async def send(env):
                if env["type"] == "user_message":
                    await blocker.block()
                return await real(env)
            rig.adapter._safe_send_envelope = send
        elif where == "linker":
            from .. import parley_turn_linker as linker
            monkeypatch.setattr(linker, "open_turn_watermark", blocker.block)
        elif where == "prepare":
            monkeypatch.setattr(_Stream, "prepare", blocker.block)
        task = _post(plugin, rig, "Hello", "umsg_a")
        if where == "stream":
            await _until(lambda: rig.gw.running is not None)
        else:
            await asyncio.wait_for(blocker.reached.wait(), 2)
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        # hermes' turn may run on (turn_active then comes from its hooks);
        # nothing of the request may stay behind.
        assert CHAT not in rig.adapter._turn_queues
        assert rig.adapter._turn_buffer.active_for_chat(CHAT) is None
        assert rig.adapter._response_message_ids == {}

    asyncio.run(run())


def test_a_connection_reset_while_preparing_leaves_nothing_behind(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch)

        async def reset(self, request):
            raise ConnectionResetError("client gone")
        monkeypatch.setattr(_Stream, "prepare", reset)
        with pytest.raises(ConnectionResetError):
            await _post(plugin, rig, "Hello", "umsg_a")
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_dispatch_that_raises_ends_the_stream_at_once(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch)

        async def boom(**_kw):
            raise RuntimeError("bad attachment")
        rig.adapter._dispatch_message = boom
        a = await asyncio.wait_for(_post(plugin, rig, "Hello", "umsg_a"), 1)
        assert _reason(a) == "failure"
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_retry_under_the_same_id_ends_the_first_stream(plugin, monkeypatch):
    async def run():
        rig = _rig(plugin, monkeypatch, ack=False)
        first = await _start_turn(plugin, rig)
        second = _post(plugin, rig, "Look it up", "umsg_a")
        assert _reason(await asyncio.wait_for(first, 1)) == "superseded"
        rig.gw.finish("umsg_a", "Found it.")
        b = await asyncio.wait_for(second, 1)
        assert _text(b) == "Found it."
        _clean(plugin, rig)

    asyncio.run(run())


def test_only_commands_hermes_resolves_take_the_command_path():
    from .. import parley_midturn as midturn
    pytest.importorskip("hermes_cli.commands")
    assert midturn.is_command("/stop") and midturn.is_command("  /approve session")
    assert not midturn.is_command("/tmp is full again"), "an unknown /word is text to hermes"
    assert not midturn.is_command("/stop", attachments=[{"type": "image"}])
    assert not midturn.is_command("stop")
