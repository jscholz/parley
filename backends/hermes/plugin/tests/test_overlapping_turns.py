"""A message posted while another turn in the same chat is still running.

Until 2026-12-26 such a message took the running turn's request slot: the
running turn's stream never heard its own end and closed 120 s later with
``response.error "turn timed out"``, addressed by the proxy to the stopped
turn. The handling now follows what hermes does (parley_midturn):

* a slash command hermes resolves (/stop, /approve, /queue …) is dispatched
  mid-run (gateway/platforms/base.py ``_handle_message_while_active``): answered
  inline with ``reply_to`` = its event, or queued as a later turn (/queue x,
  run_busy._busy_queue_command). Its request ends at once and touches nothing
  of the running turn; a turn it queues opens its own entry/window at start.
* ordinary text is folded into the running turn (redirect / steer, acked at
  most every 30 s) or queued (gateway/run_busy.py). The displaced stream ends
  at once (``superseded``); the new request ends on its own reply or turn end,
  or — never having started a turn — when hermes is idle (``absorbed``).

The rig runs the REAL route, ``_handle_streaming``, envelope fan-out, turn
buffer, parley.db write-through (``parley_state.record_envelope``) and turn
linker (``parley_turn_linker``) against temp sqlite files. The fake gateway
reproduces hermes' real sequences:
  - /stop: the agent is interrupted, the reply sent inline, THEN the task is
    cancelled (run_busy._busy_stop_command, base_session_command).
  - redirect: the running turn's final reply is re-anchored on the
    redirecting event (run_busy._redirect_active_turn).
  - refused redirect: the follow-up is drained in-band, recursively (A → B →
    C); each follow-up's on_processing_complete fires BEFORE the answer, which
    the outermost task then sends anchored on the OUTERMOST event (run_turn.py
    _run_agent_queued_followup, base.py _process_message_background).
  - session authority: the follow-up runs on a drain task spawned inside the
    first turn (inheriting its reply context); its answer and complete come
    from a separate observer task, anchored on its own event.
  - each turn persists its rows to state.db before its answer is sent / its
    follow-up completes (gateway end-of-run persistence).
"""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import json
import os
import sqlite3
import sys
import time
import types
from enum import Enum

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_user_message_broadcast import _FakeRequest, _load_plugin, _make_adapter  # noqa: E402
from .test_live_cancel_hidden import _Stream  # noqa: E402

STOPPED = "⚡ Stopped. You can continue this session."
REDIRECTED = "↪ Redirected current run. I'll adjust using your correction."
INTERRUPTING = "⚡ Interrupting current task. I'll respond to your message shortly."
QUEUED = "📥 Queued for the next turn."
CHAT = "chat-1"
SESSION = "20261226_000000_overlap"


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


def _umid(event):
    return event.message_id[4:]


# ── temp state.db (hermes' shape, as test_turn_linker) ───────────────

def _make_state_db(path):
    conn = sqlite3.connect(str(path))
    conn.executescript("""
        CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT,
            system_prompt TEXT, parent_session_id TEXT, started_at REAL NOT NULL);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
            role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT,
            timestamp REAL NOT NULL, platform_message_id TEXT,
            active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0);
    """)
    conn.execute("INSERT INTO sessions (id, source, user_id, started_at) VALUES (?, 'parley', ?, ?)",
                 (SESSION, CHAT, time.time()))
    conn.commit()
    conn.close()


def _persist(state_db, rows):
    """hermes' end-of-run persistence: [(role, content, tool_calls, tool_call_id)] → row ids."""
    conn = sqlite3.connect(str(state_db))
    ids = []
    for role, content, tool_calls, tool_call_id in rows:
        cur = conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, tool_name, timestamp) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (SESSION, role, content, tool_calls, tool_call_id, "web_search" if role == "tool" else None,
             time.time()))
        ids.append(cur.lastrowid)
    conn.commit()
    conn.close()
    return ids


class _Gateway:
    """One chat's worth of hermes. ``mode``: 'redirect' (interrupt mode,
    redirect accepted), 'interrupt' (redirect refused → queue + interrupt,
    in-band drain), 'authority' (shared-runtime FIFO, drain task)."""

    def __init__(self, adapter, state_db, *, mode="redirect", ack=True):
        self.a, self.state_db, self.mode, self.ack = adapter, state_db, mode, ack
        self.running = None          # (task, outermost event)
        self.current = None          # innermost running event
        self.gates = {}              # event id -> future resolved with the reply text
        self.anchor = {}             # running event id -> event its final reply quotes
        self.pending = []            # queued follow-ups (FIFO)
        self.tools = {}              # umid -> [call ids] the turn runs
        self.texts = {}              # umid -> the prompt hermes runs (persisted user row)
        self.rows = {}               # umid -> persisted row ids
        self.dispatch_delay = None   # a future the next dispatch waits on before reaching hermes
        self.holding = {}            # umid -> a first bubble the turn sends before its answer
        self.after_holding = {}      # umid -> future the turn waits on after that bubble

    def gate(self, umid):
        return self.gates.setdefault(f"evt-{umid}", asyncio.get_running_loop().create_future())

    def finish(self, umid, reply):
        self.gate(umid).set_result(reply)

    async def handle(self, event):
        a = self.a
        self.texts.setdefault(_umid(event), event.text)
        if self.running is None:
            self.running = (asyncio.ensure_future(self._turn(event)), event)
            return
        task, outer = self.running
        current = self.current or outer
        if event.text.startswith("/"):
            if event.text == "/stop":
                # _busy_stop_command interrupts the agent, the reply is sent
                # inline, then cancel_session_processing cancels the task.
                g = self.gate(_umid(current))
                if not g.done():
                    g.set_result("__interrupted__")
                await a.send(CHAT, STOPPED, reply_to=event.message_id)
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            elif event.text.startswith("/queue "):
                # _busy_queue_command: the args become a turn of their own
                # under the same event id, run after the current one.
                self.texts[_umid(event)] = event.text.split(None, 1)[1]
                self.pending.append(event)
                await a.send(CHAT, QUEUED, reply_to=event.message_id)
            else:
                await a.send(CHAT, f"ok {event.text}", reply_to=event.message_id)
            return
        if self.mode == "redirect":
            self.anchor[outer.message_id] = event.message_id
            if self.ack:
                await a.send(CHAT, REDIRECTED, reply_to=event.message_id)
            return
        self.pending.append(event)
        if self.mode == "interrupt":
            if self.ack:
                await a.send(CHAT, INTERRUPTING, reply_to=event.message_id)
            g = self.gate(_umid(current))
            if not g.done():
                g.set_result(None)    # the interrupted run produces no reply

    async def _tools(self, umid):
        for call in self.tools.get(umid, ()):
            await self.a._safe_send_envelope({"type": "tool_call", "chat_id": CHAT, "call_id": call,
                                              "tool_name": "web_search", "args": {}})
            await self.a._safe_send_envelope({"type": "tool_result", "chat_id": CHAT, "call_id": call,
                                              "tool_name": "web_search", "result": "ok"})

    def _persist_turn(self, umid, answer):
        rows = [("user", self.texts.get(umid, ""), None, None)]
        for call in self.tools.get(umid, ()):
            rows.append(("assistant", "", json.dumps([{"id": call, "function": {"name": "web_search",
                                                                                 "arguments": "{}"}}]), None))
            rows.append(("tool", "ok", None, call))
        if answer:
            rows.append(("assistant", answer, None, None))
        self.rows[umid] = _persist(self.state_db, rows)

    async def _run(self, event):
        """_run_agent: the turn's own work, then (when interrupted with a
        follow-up queued) the follow-up drained in-band, recursively."""
        a = self.a
        self.current = event
        await self._tools(_umid(event))
        if _umid(event) in self.holding:
            await a.send(CHAT, self.holding[_umid(event)], reply_to=event.message_id)
            if _umid(event) in self.after_holding:
                await self.after_holding[_umid(event)]
        reply = await self.gate(_umid(event))
        if reply == "__interrupted__":
            await asyncio.Event().wait()  # until cancelled
        if reply is None and self.pending and self.mode == "interrupt":
            follow = self.pending.pop(0)
            await a.on_processing_start(follow)
            answer = await self._run(follow)
            await a.on_processing_complete(follow, _Outcome.SUCCESS)
            return answer
        self._persist_turn(_umid(event), reply)
        return reply

    async def _turn(self, event):
        a = self.a
        await a.on_processing_start(event)
        if self.mode == "authority":
            # admit_message spawns the session drain from inside this turn.
            asyncio.ensure_future(self._drain())
        try:
            answer = await self._run(event)
            if answer:
                await a.send(CHAT, answer, reply_to=self.anchor.get(event.message_id, event.message_id))
        except asyncio.CancelledError:
            await a.on_processing_complete(event, _Outcome.CANCELLED)
            self.running = self.current = None
            raise
        await a.on_processing_complete(event, _Outcome.SUCCESS)
        self.running = self.current = None
        if self.mode != "authority" and self.pending:
            # base.py: the pending follow-up runs in a fresh drain task.
            follow = self.pending.pop(0)
            self.running = (asyncio.ensure_future(self._turn(follow)), follow)

    async def _drain(self):
        a = self.a
        while self.running is not None and self.running[0] is not asyncio.current_task():
            await asyncio.sleep(0.01)
            if self.running is not None and self.running[0].done():
                break
        while self.pending:
            follow = self.pending.pop(0)
            await a.on_processing_start(follow)          # on the drain task

            async def observe(follow=follow):           # its own task, no turn context
                answer = await self.gate(_umid(follow))
                await self._tools(_umid(follow))
                self._persist_turn(_umid(follow), answer)
                await a.send(CHAT, answer, reply_to=follow.message_id)
                await a.on_processing_complete(follow, _Outcome.SUCCESS)
            await asyncio.get_running_loop().create_task(observe(), context=contextvars.Context())
        # The drain task's context still lists the finished turns: a send from
        # it now must not be attributed to them.
        await a.send(CHAT, "drain notice", reply_to=None)


def _rig(plugin, monkeypatch, tmp_path, **gateway_kw):
    from ..parley_db import ParleyDB
    from ..parley_turn_buffer import TurnBuffer
    from .. import parley_turn_linker as linker
    route = plugin.parley_route_responses
    monkeypatch.setattr(route, "_TURN_TIMEOUT_S", 3)
    monkeypatch.setattr(route.web, "StreamResponse", _Stream, raising=False)
    linker._compare_hwm.clear()
    adapter = _make_adapter(plugin)
    adapter._turn_buffer = TurnBuffer()
    adapter._parley_db = ParleyDB(tmp_path / "parley.db")
    adapter._state_db_path = tmp_path / "state.db"
    _make_state_db(adapter._state_db_path)
    adapter._push_dispatcher = None
    adapter._check_http_auth = lambda req: True
    published = []
    events_mod = sys.modules[type(adapter).__module__ + ".parley_route_events"]
    monkeypatch.setattr(events_mod, "publish_out_of_turn", lambda _a, env: published.append(dict(env)) or True)
    gw = _Gateway(adapter, adapter._state_db_path, **gateway_kw)

    async def dispatch(*, chat_id, text, attachments=None, user_message_id=""):
        ev = _event(user_message_id, text)
        adapter._lifecycle.remember_event(ev.message_id, user_message_id)
        if gw.dispatch_delay is not None:
            delay, gw.dispatch_delay = gw.dispatch_delay, None
            await delay
            return  # reached hermes while still busy: folded silently, no turn, no reply
        await gw.handle(ev)
    adapter._dispatch_message = dispatch
    return types.SimpleNamespace(adapter=adapter, gw=gw, published=published, db=adapter._parley_db,
                                 linker=linker)


def _post(plugin, rig, text, umid, **metadata):
    body = {"conversation": CHAT, "input": text, "stream": True,
            "metadata": {"user_message_id": umid, **metadata}}
    return asyncio.ensure_future(plugin.parley_route_responses.handle_responses(rig.adapter, _FakeRequest(body)))


async def _until(pred, timeout=2.0):
    for _ in range(int(timeout / 0.01)):
        if pred():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition not reached")


async def _linked(rig):
    """Let the linker's off-loop closes finish."""
    for _ in range(50):
        await asyncio.sleep(0.01)
        if not rig.linker._close_tasks:
            return
    await asyncio.gather(*list(rig.linker._close_tasks))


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


def _row(rig, text):
    """The parley.db row of a reply, by its text."""
    return rig.db.fetchone("SELECT * FROM msg_links WHERE chat_id = ? AND role = 'assistant' AND content = ?",
                           (CHAT, text))


def _obs(rig, umid):
    return rig.db.fetchone("SELECT * FROM turn_observations WHERE chat_id = ? AND turn_id = ?", (CHAT, umid))


def _claims(rig, umid):
    rows = rig.db.fetchall("SELECT msg_id, agent_row_id FROM turn_links WHERE chat_id = ? AND turn_id = ?",
                           (CHAT, umid))
    return {int(r["agent_row_id"]): r["msg_id"] for r in rows}


def _assert_turn_linked(rig, umid, final_text, calls=()):
    """The turn's window closed and claimed its own rows: user row → its
    message, tool rows → tr:<call>, final → the reply's id."""
    o = _obs(rig, umid)
    assert o is not None and o["status"] == "closed", (umid, dict(o) if o else None)
    ids = rig.gw.rows[umid]
    claims = _claims(rig, umid)
    assert claims.get(ids[0]) == umid, (umid, claims, ids)
    for i, call in enumerate(calls):
        assert claims.get(ids[2 + 2 * i]) == f"tr:{call}", (umid, claims, ids)
    assert claims.get(ids[-1]) == _row(rig, final_text)["id"], (umid, claims)


def _clean(plugin, rig):
    assert CHAT not in rig.adapter._turn_queues
    assert _inflight(plugin, rig) == (False, [])
    assert rig.adapter._response_message_ids == {}


async def _start_turn(plugin, rig, text="Look it up", umid="umsg_a"):
    first = _post(plugin, rig, text, umid)
    await _until(lambda: rig.gw.running is not None)
    return first


# ── /stop typed while a turn runs ─────────────────────────────────────

def test_stop_ends_the_running_stream_as_cancelled_and_touches_nothing_of_it(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        rig.gw.tools["umsg_a"] = ["call_1"]
        first = await _start_turn(plugin, rig)
        await _until(lambda: _inflight(plugin, rig) == (True, ["umsg_a"]))
        reserved = dict(rig.adapter._response_message_ids)
        stop = await asyncio.wait_for(_post(plugin, rig, "/stop", "umsg_stop"), 2)
        # The command's own stream ends at once, quietly; its reply rides the
        # event channel, attributed to the command, under an id of its own.
        assert _reason(stop) == "command" and stop.ended
        assert _replies(rig) == [(STOPPED, "umsg_stop")]
        assert _row(rig, STOPPED)["id"] not in reserved.values()
        a = await asyncio.wait_for(first, 1)
        assert _reason(a) == "cancelled" and "turn timed out" not in a.text() and STOPPED not in a.text()
        assert any(e == "response.output_item.added" for e, _ in _events(a)), "its tool event stayed on it"
        ends = [e for e in rig.published if e["type"] == "turn_end"]
        assert [(e["user_message_id"], e["outcome"], e["replied"]) for e in ends] == [("umsg_a", "cancelled", False)]
        await _linked(rig)
        assert _obs(rig, "umsg_a")["status"] == "open", "the stop's reply did not close the turn's window"
        assert _obs(rig, "umsg_stop") is None
        _clean(plugin, rig)

    asyncio.run(run())


def test_while_a_command_is_answered_the_running_turn_keeps_its_state(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        rig.gw.tools["umsg_a"] = ["call_1"]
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
        assert _item_id(a) == reserved[CHAT] == _row(rig, "Done.")["id"], "live and durable share one id"
        assert _replies(rig) == [("ok /approve", "umsg_ok")]
        await _linked(rig)
        _assert_turn_linked(rig, "umsg_a", "Done.", ["call_1"])
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_command_that_queues_a_turn_gets_its_entry_and_window_when_it_starts(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        rig.gw.tools["umsg_q"] = ["call_q"]
        first = await _start_turn(plugin, rig)
        q = await asyncio.wait_for(_post(plugin, rig, "/queue summarize the logs", "umsg_q"), 2)
        assert _reason(q) == "command"
        assert _replies(rig) == [(QUEUED, "umsg_q")]
        rig.gw.finish("umsg_a", "First.")
        assert _terminal(await asyncio.wait_for(first, 1))[0] == "response.completed"
        await _until(lambda: "evt-umsg_q" in rig.gw.gates)
        assert _inflight(plugin, rig) == (True, ["umsg_q"]), "its in-flight entry opened at its start"
        rig.gw.finish("umsg_q", "Logs summarized.")
        await _until(lambda: rig.gw.running is None)
        assert _replies(rig)[-1] == ("Logs summarized.", "umsg_q")
        await _linked(rig)
        _assert_turn_linked(rig, "umsg_a", "First.")
        _assert_turn_linked(rig, "umsg_q", "Logs summarized.", ["call_q"])
        _clean(plugin, rig)

    asyncio.run(run())


# ── ordinary text while a turn runs: redirect (hermes' default) ──────

def test_a_correction_ends_the_displaced_stream_at_once_and_its_ack_answers_it(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        first = await _start_turn(plugin, rig, "Book a table for Monday")
        second = await asyncio.wait_for(_post(plugin, rig, "Actually Tuesday", "umsg_b"), 2)
        a = await asyncio.wait_for(first, 1)
        assert _reason(a) == "superseded" and "turn timed out" not in a.text()
        assert _terminal(second)[0] == "response.completed" and _text(second) == REDIRECTED
        assert _item_id(second) == _row(rig, REDIRECTED)["id"]
        assert _inflight(plugin, rig) == (True, ["umsg_a"]), "the running turn's prompt stays in flight"
        rig.gw.finish("umsg_a", "Booked for Tuesday.")
        await _until(lambda: rig.gw.running is None)
        # The final reply (re-anchored on B by hermes) belongs to the running turn.
        assert _replies(rig) == [("Booked for Tuesday.", "umsg_a")]
        await _linked(rig)
        _assert_turn_linked(rig, "umsg_a", "Booked for Tuesday.")
        assert _obs(rig, "umsg_b") is None
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_folded_correction_without_an_ack_ends_when_the_turn_ends(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path, ack=False)
        rig.gw.tools["umsg_a"] = ["call_9"]
        first = await _start_turn(plugin, rig, "Book a table for Monday")
        second = _post(plugin, rig, "Actually Tuesday", "umsg_b")
        await asyncio.wait_for(first, 1)
        await asyncio.sleep(0.05)
        assert not second.done(), "nothing has answered it yet"
        await rig.adapter._safe_send_envelope({"type": "tool_call", "chat_id": CHAT, "call_id": "call_x",
                                               "tool_name": "web_search", "args": {}})
        rig.gw.finish("umsg_a", "Booked for Tuesday.")
        b = await asyncio.wait_for(second, 1)
        assert _reason(b) == "absorbed" and _text(b) == "" and "turn timed out" not in b.text()
        assert not any(e == "response.output_item.added" for e, _ in _events(b)), \
            "the running turn's tool event never rides an unstarted request"
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_mid_turn_message_whose_dispatch_returns_after_the_turn_ended_ends_promptly(plugin, monkeypatch, tmp_path):
    """The idle signal comes while the message is still being dispatched
    (attachment enrichment, a compression-lock read); hermes then folds or
    drops it silently. No path may leave it waiting for the turn timeout."""
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path, ack=False)
        first = await _start_turn(plugin, rig)
        delay = rig.gw.dispatch_delay = asyncio.get_running_loop().create_future()
        second = _post(plugin, rig, "Also this", "umsg_b")
        await asyncio.sleep(0.02)
        rig.gw.finish("umsg_a", "Done.")
        await asyncio.wait_for(first, 1)
        await _until(lambda: rig.gw.running is None)
        delay.set_result(None)
        b = await asyncio.wait_for(second, 1)
        assert _reason(b) == "absorbed"
        _clean(plugin, rig)

    asyncio.run(run())


def test_an_unattributed_send_never_takes_a_mid_turn_requests_reserved_id(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path, ack=False)
        first = await _start_turn(plugin, rig)
        second = _post(plugin, rig, "Actually Tuesday", "umsg_b")
        await _until(lambda: rig.adapter._turn_queues.get(CHAT) is not None
                     and rig.adapter._turn_queues[CHAT].user_message_id == "umsg_b")
        await asyncio.wait_for(first, 1)
        reserved = rig.adapter._response_message_ids[CHAT]
        await rig.adapter.send(CHAT, "Side note from a background job.")
        assert _row(rig, "Side note from a background job.")["id"] != reserved
        assert rig.adapter._response_message_ids[CHAT] == reserved
        await rig.adapter.send(CHAT, REDIRECTED, reply_to="evt-umsg_b")
        b = await asyncio.wait_for(second, 1)
        assert _item_id(b) == reserved == _row(rig, REDIRECTED)["id"]
        rig.gw.finish("umsg_a", "Done.")
        await _until(lambda: rig.gw.running is None)

    asyncio.run(run())


# ── redirect refused → interrupt + in-band follow-ups ────────────────

def test_an_in_band_follow_ups_answer_is_attributed_and_linked_to_it(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path, mode="interrupt", ack=False)
        rig.gw.tools["umsg_b"] = ["call_b1", "call_b2"]
        first = await _start_turn(plugin, rig, "Summarise the thread")
        second = _post(plugin, rig, "No, the other one", "umsg_b")
        assert _reason(await asyncio.wait_for(first, 1)) == "superseded"
        await _until(lambda: "evt-umsg_b" in rig.gw.gates)
        assert _inflight(plugin, rig) == (True, ["umsg_b"]), "its entry opened when its turn started"
        rig.gw.finish("umsg_b", "Here is the other one.")
        b = await asyncio.wait_for(second, 1)
        assert _reason(b) == "success", "its complete precedes its answer (hermes' order)"
        await _until(lambda: rig.gw.running is None)
        assert _replies(rig) == [("Here is the other one.", "umsg_b")], \
            "sent from the enclosing task, still the follow-up's answer"
        ends = {e["user_message_id"]: e["replied"] for e in rig.published if e["type"] == "turn_end"}
        assert ends == {"umsg_b": False, "umsg_a": True}
        await _linked(rig)
        _assert_turn_linked(rig, "umsg_b", "Here is the other one.", ["call_b1", "call_b2"])
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_chain_of_in_band_follow_ups_answers_with_the_innermost(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path, mode="interrupt", ack=False)
        rig.gw.tools["umsg_c"] = ["call_c"]
        first = await _start_turn(plugin, rig, "Summarise the thread")
        second = _post(plugin, rig, "No, the other one", "umsg_b")
        await _until(lambda: "evt-umsg_b" in rig.gw.gates)
        third = _post(plugin, rig, "Actually both", "umsg_c")
        assert _reason(await asyncio.wait_for(first, 1)) == "superseded"
        assert _reason(await asyncio.wait_for(second, 1)) == "superseded"
        await _until(lambda: "evt-umsg_c" in rig.gw.gates)
        rig.gw.finish("umsg_c", "Both, summarised.")
        assert _reason(await asyncio.wait_for(third, 1)) == "success"
        await _until(lambda: rig.gw.running is None)
        assert _replies(rig) == [("Both, summarised.", "umsg_c")]
        await _linked(rig)
        _assert_turn_linked(rig, "umsg_c", "Both, summarised.", ["call_c"])
        _clean(plugin, rig)

    asyncio.run(run())


def test_an_interrupt_ack_answers_the_follow_ups_request(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path, mode="interrupt")
        first = await _start_turn(plugin, rig, "Summarise the thread")
        second = await asyncio.wait_for(_post(plugin, rig, "No, the other one", "umsg_b"), 2)
        assert _text(second) == INTERRUPTING
        assert _reason(await asyncio.wait_for(first, 1)) == "superseded"
        await _until(lambda: "evt-umsg_b" in rig.gw.gates)
        rig.gw.finish("umsg_b", "Here is the other one.")
        await _until(lambda: rig.gw.running is None)
        assert _replies(rig) == [("Here is the other one.", "umsg_b")]
        await _linked(rig)
        _assert_turn_linked(rig, "umsg_b", "Here is the other one.")
        _clean(plugin, rig)

    asyncio.run(run())


# ── session authority: the follow-up runs on the drain task ──────────

def test_a_queued_follow_up_under_the_session_authority(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path, mode="authority")
        rig.gw.tools["umsg_b"] = ["call_b"]
        first = await _start_turn(plugin, rig, "Summarise the thread")
        second = _post(plugin, rig, "Then the next one", "umsg_b")
        assert _reason(await asyncio.wait_for(first, 1)) == "superseded"
        rig.gw.finish("umsg_a", "Summary.")
        b = await asyncio.wait_for(second, 1)
        assert _reason(b) == "absorbed" and "turn timed out" not in b.text()
        await _until(lambda: "evt-umsg_b" in rig.gw.gates)
        assert _inflight(plugin, rig) == (True, ["umsg_b"])
        rig.gw.finish("umsg_b", "Next one.")
        await _until(lambda: any(t == "drain notice" for t, _ in _replies(rig)))
        assert _replies(rig) == [("Summary.", "umsg_a"), ("Next one.", "umsg_b"), ("drain notice", None)], \
            "the drain task's stale reply context attributes nothing"
        await _linked(rig)
        _assert_turn_linked(rig, "umsg_a", "Summary.")
        _assert_turn_linked(rig, "umsg_b", "Next one.", ["call_b"])
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_turn_cancelled_inside_its_start_hook_is_not_left_running(plugin, monkeypatch, tmp_path):
    """session_producer_lifecycle._open: cancelled inside on_processing_start,
    hermes never calls on_processing_complete for that turn."""
    from .. import parley_midturn as midturn

    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        midturn.defer_open(rig.adapter, CHAT, "umsg_b", "Then the next one")
        entered = asyncio.Event()

        async def slow_open(*a, **k):
            entered.set()
            await asyncio.Event().wait()
        monkeypatch.setattr(rig.linker, "open_turn_watermark", slow_open)
        rig.adapter._lifecycle.remember_event("evt-umsg_b", "umsg_b")
        hook = asyncio.ensure_future(rig.adapter.on_processing_start(_event("umsg_b")))
        await asyncio.wait_for(entered.wait(), 1)
        hook.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await hook
        assert rig.adapter._lifecycle.is_active(CHAT) is False
        assert plugin.parley_route_items.turn_is_active(rig.adapter, CHAT) is False

    asyncio.run(run())


# ── the ordinary single turn is unchanged ────────────────────────────

def test_a_single_turn_streams_records_and_links_as_before(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        rig.gw.tools["umsg_a"] = ["call_1"]
        first = await _start_turn(plugin, rig, "Hello")
        await _until(lambda: _inflight(plugin, rig) == (True, ["umsg_a"]))
        rig.gw.finish("umsg_a", "Hi there.")
        a = await asyncio.wait_for(first, 1)
        assert _terminal(a)[0] == "response.completed" and _text(a) == "Hi there."
        assert _item_id(a) == _row(rig, "Hi there.")["id"]
        assert _row(rig, "Hi there.")["status"] == "final"
        await _until(lambda: rig.gw.running is None)
        ends = [e for e in rig.published if e["type"] == "turn_end"]
        assert [(e["outcome"], e["replied"]) for e in ends] == [("success", True)]
        await _linked(rig)
        _assert_turn_linked(rig, "umsg_a", "Hi there.", ["call_1"])
        _clean(plugin, rig)

    asyncio.run(run())


# ── delivery when the stream is gone ─────────────────────────────────

def test_a_stored_reply_counts_as_delivered_while_the_events_lane_reconnects(plugin, monkeypatch, tmp_path):
    """No /v1/events subscriber for a moment: a reply stored in parley.db
    (and in the replay ring the proxy resumes from) is delivered; reporting
    it failed made hermes re-send it as a plain-text fallback."""
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        events_mod = sys.modules[type(rig.adapter).__module__ + ".parley_route_events"]
        monkeypatch.setattr(events_mod, "publish_out_of_turn", lambda _a, env: False)
        res = await rig.adapter.send(CHAT, "A late reply.")
        assert res.success and _row(rig, "A late reply.") is not None
        rig.adapter._parley_db = None
        res = await rig.adapter.send(CHAT, "Neither stored nor delivered.")
        assert not res.success, "never reported delivered when it was neither stored nor delivered"

    asyncio.run(run())


def test_a_live_ask_reply_on_the_events_lane_carries_its_metadata_on_the_delta(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        meta = {"version": 1, "kind": "check"}
        rig.adapter.remember_input("umsg_l", "live_ask")
        await rig.adapter._safe_send_envelope({"type": "user_message", "chat_id": CHAT, "message_id": "umsg_l",
                                               "text": "Is it on?", "origin": "live_ask",
                                               "live_ask": dict(meta, user_message_id="umsg_l")})
        rig.adapter._lifecycle.remember_event("evt-umsg_l", "umsg_l")
        await rig.adapter.send(CHAT, "Yes.", reply_to="evt-umsg_l")
        delta = next(e for e in rig.published if e["type"] == "reply_delta")
        assert delta.get("live_ask", {}).get("kind") == "check"

    asyncio.run(run())


def test_a_blocking_caller_whose_turn_ended_without_a_reply_gets_incomplete(plugin, monkeypatch):
    route = plugin.parley_route_responses
    adapter = _make_adapter(plugin)
    adapter._turn_buffer = None

    async def dispatch(**_kw):
        return None
    adapter._dispatch_message = dispatch

    async def go():
        queue = asyncio.Queue()
        queue.put_nowait({"type": "turn_end", "chat_id": CHAT, "user_message_id": "umsg_b", "outcome": "absorbed"})
        return await asyncio.wait_for(route._handle_blocking(adapter, CHAT, "hi", queue, "resp_1", "msg_1", 0,
                                                             user_message_id="umsg_b"), 2)
    resp = asyncio.run(go())
    body = json.loads(resp.text) if hasattr(resp, "text") and isinstance(resp.text, str) else resp
    status = body["status"] if isinstance(body, dict) else getattr(resp, "status_text", None)
    assert status == "incomplete"


# ── every exit path frees the slot ───────────────────────────────────

class _Blocker:
    def __init__(self):
        self.reached = asyncio.Event()

    async def block(self, *a, **k):
        self.reached.set()
        await asyncio.Event().wait()


@pytest.mark.parametrize("where", ["user_message", "linker", "prepare", "stream"])
def test_a_client_gone_at_any_await_leaves_nothing_behind(plugin, monkeypatch, tmp_path, where):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        blocker = _Blocker()
        if where == "user_message":
            real = rig.adapter._safe_send_envelope

            async def send(env):
                if env["type"] == "user_message":
                    await blocker.block()
                return await real(env)
            rig.adapter._safe_send_envelope = send
        elif where == "linker":
            monkeypatch.setattr(rig.linker, "open_turn_watermark", blocker.block)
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


def test_a_connection_reset_while_preparing_leaves_nothing_behind(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)

        async def reset(self, request):
            raise ConnectionResetError("client gone")
        monkeypatch.setattr(_Stream, "prepare", reset)
        with pytest.raises(ConnectionResetError):
            await _post(plugin, rig, "Hello", "umsg_a")
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_dispatch_that_raises_ends_the_stream_at_once(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)

        async def boom(**_kw):
            raise RuntimeError("bad attachment")
        rig.adapter._dispatch_message = boom
        a = await asyncio.wait_for(_post(plugin, rig, "Hello", "umsg_a"), 1)
        assert _reason(a) == "failure"
        _clean(plugin, rig)

    asyncio.run(run())


def test_a_retry_under_the_same_id_ends_the_first_stream(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path, ack=False)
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
    assert midturn.is_command("/stop", attachments=[{"type": "image"}]), "hermes dispatches it with media too"
    assert not midturn.is_command("/tmp is full again"), "an unknown /word is text to hermes"
    assert not midturn.is_command("stop")
    assert midturn.command_prompt("/queue summarize the logs") == "summarize the logs"
    assert midturn.command_prompt("/retry") == "/retry"


# ── round 3 ──────────────────────────────────────────────────────────

def test_a_mid_turn_request_whose_turn_start_is_cancelled_ends_at_once(plugin, monkeypatch, tmp_path):
    """Cancelled inside its start hook (deferred open in flight): the
    request is settled as cancelled at once, and a later complete for that
    event still names its message."""
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path, ack=False)
        first = await _start_turn(plugin, rig)
        second = _post(plugin, rig, "Then this", "umsg_b")
        await asyncio.wait_for(first, 1)
        entered = asyncio.Event()

        async def slow_open(*a, **k):
            entered.set()
            await asyncio.Event().wait()
        monkeypatch.setattr(rig.linker, "open_turn_watermark", slow_open)
        hook = asyncio.ensure_future(rig.adapter.on_processing_start(_event("umsg_b")))
        await asyncio.wait_for(entered.wait(), 1)
        hook.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await hook
        b = await asyncio.wait_for(second, 1)
        assert _reason(b) == "cancelled"
        await rig.adapter.on_processing_complete(_event("umsg_b"), _Outcome.CANCELLED)
        ends = [e for e in rig.published if e["type"] == "turn_end"]
        assert ends[-1]["user_message_id"] == "umsg_b" and ends[-1]["outcome"] == "cancelled"
        rig.gw.finish("umsg_a", "Done.")
        await _until(lambda: rig.gw.running is None)

    asyncio.run(run())


def _final_rows(rig):
    return [(r["content"], r["origin"], r["live_ask"]) for r in rig.db.fetchall(
        "SELECT content, origin, live_ask FROM msg_links WHERE chat_id = ? AND role = 'assistant' "
        "AND status = 'final' ORDER BY rowid", (CHAT,))]


def _pushes(rig):
    return [e.get("should_push") for e in rig.published if e["type"] == "reply_final"]


def test_a_two_bubble_turn_persists_as_before(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        rig.gw.holding["umsg_a"] = "One moment."
        first = await _start_turn(plugin, rig)
        assert _text(await asyncio.wait_for(first, 1)) == "One moment."
        rig.gw.finish("umsg_a", "Here it is.")
        await _until(lambda: rig.gw.running is None)
        assert _final_rows(rig) == [("One moment.", None, None), ("Here it is.", None, None)]
        assert _pushes(rig) == [True]  # the first rode the stream (its push is the stream's)
        late = [e for e in rig.published if e["type"] == "reply_final"][0]
        assert "live_ask" not in late

    asyncio.run(run())


def test_a_live_ask_between_two_bubbles_does_not_relabel_the_second(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        rig.gw.holding["umsg_a"] = "One moment."
        held = rig.gw.after_holding["umsg_a"] = asyncio.get_running_loop().create_future()
        first = await _start_turn(plugin, rig)
        await asyncio.wait_for(first, 1)
        rig.adapter.remember_input("umsg_l", "live_ask")
        await rig.adapter._safe_send_envelope({"type": "user_message", "chat_id": CHAT, "message_id": "umsg_l",
                                               "text": "Is it on?", "origin": "live_ask",
                                               "live_ask": {"version": 1, "kind": "check",
                                                            "user_message_id": "umsg_l"}})
        held.set_result(None)
        rig.gw.finish("umsg_a", "Here it is.")
        await _until(lambda: rig.gw.running is None)
        assert _final_rows(rig) == [("One moment.", None, None), ("Here it is.", None, None)]
        assert _pushes(rig) == [True]

    asyncio.run(run())


def test_settling_a_superseded_request_leaves_the_newer_one_alone(plugin, monkeypatch, tmp_path):
    from .. import parley_midturn as midturn

    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        old, new = asyncio.Queue(), asyncio.Queue()
        for q, umid in ((old, "umsg_b"), (new, "umsg_c")):
            q.user_message_id, q.live_ask, q.displacing, q.turn_started, q.dispatched = umid, False, True, False, True
        rig.adapter._turn_queues[CHAT] = new
        midturn._settle_if_idle(rig.adapter, CHAT, old)
        assert new.empty() and rig.adapter._turn_queues[CHAT] is new

    asyncio.run(run())


def test_a_bare_queue_with_media_opens_a_window_that_is_not_a_command_turn(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        first = await _start_turn(plugin, rig)
        body = {"conversation": CHAT, "input": "/queue", "stream": True,
                "metadata": {"user_message_id": "umsg_q"},
                "attachments": [{"type": "image", "mimeType": "image/png", "fileName": "a.png",
                                 "content": "data:image/png;base64,AA=="}]}
        q = await asyncio.wait_for(plugin.parley_route_responses.handle_responses(rig.adapter, _FakeRequest(body)), 2)
        assert _reason(q) == "command"
        assert rig.adapter.__dict__["_deferred_turn_opens"]["umsg_q"] == (CHAT, "")
        rig.gw.finish("umsg_a", "Done.")
        await asyncio.wait_for(first, 1)

    asyncio.run(run())


def test_a_full_stream_queue_sends_the_reply_final_to_the_events_lane(plugin, monkeypatch, tmp_path):
    async def run():
        rig = _rig(plugin, monkeypatch, tmp_path)
        full = asyncio.Queue(maxsize=1)
        full.put_nowait({"type": "typing"})
        full.user_message_id, full.live_ask = "umsg_a", False
        rig.adapter._turn_queues[CHAT] = full
        await rig.adapter._safe_send_envelope({"type": "reply_final", "chat_id": CHAT, "message_id": "msg_x",
                                               "user_message_id": "umsg_a"})
        assert any(e["type"] == "reply_final" for e in rig.published), "fell through to the events lane"
        assert CHAT not in rig.adapter._turn_queues

    asyncio.run(run())
