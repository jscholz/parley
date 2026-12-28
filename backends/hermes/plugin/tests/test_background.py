"""Background work presence (parley_background): the agent's async
delegations per chat, published as ``background`` envelopes and listed on
the conversation rows.

A fake registry stands in for hermes' ``list_async_delegations`` /
``active_count`` / ``interrupt_for_session``; the real record shape is
the one ``list_async_delegations()`` returns (goal/goals, role, status,
dispatched_at, session_key, parent_session_id, children_activity).
"""
from __future__ import annotations

import asyncio
import logging
import os
import sys
import threading
import types

import pytest

from .. import parley_background as bg
from .. import parley_route_conversations as route_conv

CHAT = "6f0c2a8e-1111-4222-8333-944455556666"
KEY = f"agent:main:parley:dm:{CHAT}"


class FakeRegistry:
    def __init__(self, records=None):
        self.records = list(records or [])
        self.list_calls = 0
        self.count_calls = 0
        self.interrupts: list = []
        self.raise_on_list: BaseException | None = None

    def active_count(self):
        self.count_calls += 1
        return sum(1 for r in self.records if r.get("status") in bg.LIVE_STATES)

    def list_async_delegations(self):
        self.list_calls += 1
        if self.raise_on_list is not None:
            raise self.raise_on_list
        return [dict(r) for r in self.records]

    def interrupt_for_session(self, session_key="", origin_ui_session_id="", parent_session_id="", reason=""):
        self.interrupts.append((session_key, parent_session_id, reason))
        return sum(1 for r in self.records if r.get("status") in bg.STOPPABLE_STATES
                   and (r.get("session_key") == session_key or r.get("parent_session_id") == parent_session_id))


def record(did="deleg_aaaa0001", *, status="running", goals=None, calls=(27, 16), tools=("web_search", None),
           idles=(0.4, 5.2), session_key=KEY, parent="sess_parent", role="leaf", at=1000.0):
    goals = goals if goals is not None else [
        "Find primary evidence for the home-office deduction in the uploaded documents",
        "Collect 2026 donation receipts from mail.",
    ]
    return {
        "delegation_id": did, "goal": goals[0], "goals": goals, "is_batch": True, "role": role,
        "status": status, "dispatched_at": at, "session_key": session_key, "parent_session_id": parent,
        "origin_session_id": "", "seconds_since_progress": 1.0,
        "children_activity": [
            {"api_calls": c, "current_tool": t, "seconds_since_activity": i}
            for c, t, i in zip(calls, tools, idles)
        ],
    }


class Clock:
    def __init__(self, t=2000.0):
        self.t = t

    def __call__(self):
        return self.t


def make(registry, *, subscribers=True, resolve=lambda sid: None, clock=None):
    published: list = []
    mon = bg.BackgroundMonitor(
        publish=published.append, has_subscribers=lambda: subscribers,
        resolve_session_id=resolve, registry=registry, clock=clock or Clock())
    return mon, published


# ── pure pieces ──────────────────────────────────────────────────────


def test_chat_id_from_session_key_any_profile_namespace():
    assert bg.chat_id_from_session_key(KEY) == CHAT
    assert bg.chat_id_from_session_key(f"agent:work:parley:dm:{CHAT}") == CHAT
    assert bg.chat_id_from_session_key("agent:main:telegram:dm:123") is None
    assert bg.chat_id_from_session_key("") is None and bg.chat_id_from_session_key(None) is None


def test_short_label_first_words_sentence_case_no_punct_and_bounded():
    assert bg.short_label("find primary evidence for the home-office deduction in docs") == "Find primary evidence for the home-office"
    assert bg.short_label("Collect receipts.") == "Collect receipts"
    assert bg.short_label("**Audit** the `ledger`!\nsecond line ignored") == "Audit the ledger"
    assert bg.short_label("") == "Background work" and bg.short_label(None) == "Background work"
    long = "x" * 500
    assert len(bg.short_label(long)) <= bg.MAX_LABEL_CHARS


def test_unit_from_record_shape():
    u = bg.unit_from_record(record())
    assert u["id"] == "deleg_aaaa0001" and u["kind"] == "delegation" and u["status"] == "running"
    assert u["label"] == "Find primary evidence for the home-office" and u["role"] == "leaf"
    assert u["started_at"] == 1000.0 and u["stoppable"] is True and u["idle_s"] == 1.0
    assert [c["api_calls"] for c in u["children"]] == [27, 16]
    assert u["children"][0]["tool"] == "web_search" and "tool" not in u["children"][1]
    assert u["children"][1]["idle_s"] == 5.2
    assert u["children"][1]["label"] == "Collect 2026 donation receipts from mail"
    # Never the raw prompt: labels are bounded.
    assert all(len(c["label"]) <= bg.MAX_LABEL_CHARS for c in u["children"])


def test_unit_split_by_task_indexes_and_single_goal_cron_run():
    rec = record(goals=["alpha one", "beta two", "gamma three"])
    rec["task_indexes"] = [2]
    rec["children_activity"] = [{"api_calls": 4, "current_tool": "terminal", "seconds_since_activity": 1}]
    u = bg.unit_from_record(rec)
    assert u["label"] == "Gamma three" and [c["label"] for c in u["children"]] == ["Gamma three"]
    assert u["children"][0]["id"] == "deleg_aaaa0001:2"
    cron = {"delegation_id": "deleg_c", "goal": "Manual run of cron job 'Brief' (abc)", "role": "cron_run",
            "status": "finalizing", "dispatched_at": 5.0, "session_key": KEY}
    cu = bg.unit_from_record(cron)
    assert cu["role"] == "cron_run" and cu["stoppable"] is False and len(cu["children"]) == 1
    assert cu["children"][0]["api_calls"] == 0


# ── poll loop decisions ──────────────────────────────────────────────


def test_appear_progress_throttle_status_change_disappear_keepalive():
    reg = FakeRegistry([record()])
    clock = Clock(2000.0)
    mon, out = make(reg, clock=clock)
    # appear → at once
    envs = mon.apply(mon.collect())
    assert len(envs) == 1 and envs[0]["type"] == "background" and envs[0]["chat_id"] == CHAT
    assert envs[0]["ttl_s"] == bg.TTL_S and envs[0]["ts"] == 2000.0 and len(envs[0]["units"]) == 1
    # progress within the throttle → held
    reg.records[0]["children_activity"][0]["api_calls"] = 30
    clock.t += 3
    assert mon.apply(mon.collect()) == []
    assert mon.units_for(CHAT)[0]["children"][0]["api_calls"] == 30   # state is current anyway
    # after the throttle → sent
    clock.t += bg.PROGRESS_THROTTLE_S
    envs = mon.apply(mon.collect())
    assert len(envs) == 1 and envs[0]["units"][0]["children"][0]["api_calls"] == 30
    # status change → at once, inside the throttle
    reg.records[0]["status"] = "stalling"
    clock.t += 1
    envs = mon.apply(mon.collect())
    assert len(envs) == 1 and envs[0]["units"][0]["status"] == "stalling"
    # nothing changes → keepalive after KEEPALIVE_S, not before
    clock.t += bg.KEEPALIVE_S - 1
    assert mon.apply(mon.collect()) == []
    clock.t += 1.5
    assert len(mon.apply(mon.collect())) == 1
    # disappear (terminal) → units [] once, then the chat is forgotten
    reg.records[0]["status"] = "completed"
    clock.t += 1
    envs = mon.apply(mon.collect())
    assert len(envs) == 1 and envs[0]["units"] == []
    clock.t += 60
    assert mon.apply(mon.collect()) == [] and mon.all_units() == {}


def test_idle_clock_ticking_alone_is_not_progress():
    reg = FakeRegistry([record(idles=(10.0, 20.0))])
    clock = Clock()
    mon, _ = make(reg, clock=clock)
    mon.apply(mon.collect())
    reg.records[0]["children_activity"][0]["seconds_since_activity"] = 25.0
    clock.t += bg.PROGRESS_THROTTLE_S + 1
    assert mon.apply(mon.collect()) == []


def test_nothing_running_costs_one_counter_call():
    reg = FakeRegistry([])
    mon, out = make(reg)
    for _ in range(5):
        assert mon.apply(mon.collect()) == []
    assert reg.count_calls == 5 and reg.list_calls == 0


def test_tick_publishes_and_no_subscriber_means_no_polling():
    reg = FakeRegistry([record()])

    async def go():
        mon, out = make(reg, subscribers=False)
        mon.start()
        mon.poke()
        await asyncio.sleep(0.05)
        assert reg.list_calls == 0 and reg.count_calls == 0 and out == []
        await mon.stop_loop()
        mon2, out2 = make(reg, subscribers=True)
        mon2.start()
        mon2.poke()
        for _ in range(100):
            if out2:
                break
            await asyncio.sleep(0.01)
        await mon2.stop_loop()
        return out2

    out2 = asyncio.run(go())
    assert out2 and out2[0]["chat_id"] == CHAT


def test_registry_exception_logged_once_and_loop_survives(caplog):
    reg = FakeRegistry([record()])
    reg.raise_on_list = RuntimeError("boom")

    async def go():
        mon, out = make(reg)
        mon._chats["x"] = bg._ChatState()   # force the full list path
        with caplog.at_level(logging.WARNING, logger=bg.__name__):
            for _ in range(3):
                assert await mon.tick() == 0
        reg.raise_on_list = None
        mon._chats.clear()
        assert await mon.tick() == 1
        return out

    out = asyncio.run(go())
    assert len([r for r in caplog.records if "background poll failed" in r.getMessage()]) == 1
    assert out and out[0]["chat_id"] == CHAT


def test_hook_poke_from_worker_thread_wakes_the_loop():
    reg = FakeRegistry([record()])

    async def go():
        mon, out = make(reg)
        mon.start()
        await asyncio.sleep(0)    # let the loop enter its wait
        t = threading.Thread(target=mon.poke)
        t.start(); t.join()
        for _ in range(50):       # well under POLL_INTERVAL_S (2 s)
            if out:
                break
            await asyncio.sleep(0.01)
        await mon.stop_loop()
        return out

    assert asyncio.run(go())


# ── chat mapping ─────────────────────────────────────────────────────


def test_chat_mapping_session_key_then_session_id_fallback():
    rotated = record("deleg_b", session_key="sess_durable_id", parent="sess_parent_9")
    other = record("deleg_c", session_key="agent:main:telegram:dm:42", parent="sess_tg")
    reg = FakeRegistry([record(), rotated, other])
    seen = []

    def resolve(sid):
        seen.append(sid)
        return "chat-two" if sid == "sess_parent_9" else None

    mon, _ = make(reg, resolve=resolve)
    by_chat = mon.collect()
    assert set(by_chat) == {CHAT, "chat-two"}
    assert "sess_tg" in seen          # tried, not Parley → dropped


# ── both import layouts ──────────────────────────────────────────────


def test_load_registry_prefers_new_layout_and_falls_back(monkeypatch):
    new = types.ModuleType("fake_new_bg")
    old = types.ModuleType("fake_old_bg")
    old.list_async_delegations = lambda: []
    monkeypatch.setitem(sys.modules, "fake_new_bg", new)       # no function → skipped
    monkeypatch.setitem(sys.modules, "fake_old_bg", old)
    assert bg.load_registry(("fake_missing_bg", "fake_new_bg", "fake_old_bg")) is old
    new.list_async_delegations = lambda: []
    assert bg.load_registry(("fake_new_bg", "fake_old_bg")) is new
    assert bg.load_registry(("fake_missing_bg",)) is None


def test_missing_registry_is_quiet():
    mon = bg.BackgroundMonitor(publish=lambda e: None, has_subscribers=lambda: True,
                               registry_names=("fake_missing_bg",))
    assert mon.collect() == {} and mon.collect() == {}
    assert mon.stop_chat(CHAT)["error"] == "unsupported"


# ── stop ─────────────────────────────────────────────────────────────


def test_stop_chat_nothing_running_and_success():
    reg = FakeRegistry([record()])
    mon, _ = make(reg)
    r = mon.stop_chat("some-other-chat")
    assert r["ok"] is False and r["error"] == "nothing_running" and reg.interrupts == []
    r = mon.stop_chat(CHAT)
    assert r["ok"] is True and r["stopped"] == 1 and r["units"] == ["deleg_aaaa0001"]
    assert reg.interrupts == [(KEY, "sess_parent", "parley_stop")]


class _Req:
    def __init__(self, body):
        self._body = body

    async def json(self):
        if isinstance(self._body, Exception):
            raise self._body
        return self._body


class _Adapter:
    def __init__(self, monitor, auth=True):
        self._background = monitor
        self._auth = auth

    def _check_http_auth(self, _request):
        return self._auth


def _status_body(resp):
    import json
    return resp.status, json.loads(resp.text)


def test_stop_endpoint_validation_wrong_chat_nothing_running_success():
    reg = FakeRegistry([record()])
    mon, _ = make(reg)

    async def call(body, auth=True, monitor=mon):
        return _status_body(await bg.handle_stop(_Adapter(monitor, auth), _Req(body)))

    async def go():
        resp = await bg.handle_stop(_Adapter(mon, auth=False), _Req({"chat_id": CHAT}))
        assert resp.status == 401
        assert (await call(ValueError("bad json")))[0] == 400
        assert (await call({"chat_id": ""}))[0] == 400
        assert (await call({"chat_id": 7}))[0] == 400
        assert (await call({"chat_id": "telegram:42"}))[0] == 400
        st, body = await call({"chat_id": "parley:not-a-chat"})
        assert st == 404 and body["error"] == "nothing_running"
        assert (await call({"chat_id": CHAT}, monitor=None))[0] == 501
        st, body = await call({"chat_id": f"parley:{CHAT}"})
        assert st == 200 and body["ok"] and body["stopped"] == 1 and body["chat_id"] == f"parley:{CHAT}"

    asyncio.run(go())
    assert reg.interrupts == [(KEY, "sess_parent", "parley_stop")]


# ── conversation list metadata ───────────────────────────────────────


def test_conversation_list_metadata_carries_units():
    reg = FakeRegistry([record()])
    mon, _ = make(reg)

    async def go():
        units = await route_conv._background_by_chat(_Adapter(mon))
        return units

    units = asyncio.run(go())
    assert route_conv._background_meta(units, CHAT)["background"][0]["id"] == "deleg_aaaa0001"
    assert route_conv._background_meta(units, "idle-chat") == {}
    assert asyncio.run(route_conv._background_by_chat(_Adapter(None))) == {}


def test_list_handlers_attach_background(monkeypatch):
    reg = FakeRegistry([record()])
    mon, _ = make(reg)
    row = (CHAT, "parley", "dm", "Tax", 3, 1, 2, 100, 90, "hi", "s1")
    idle = ("idle-chat", "parley", "dm", "Idle", 1, 1, 0, 100, 90, "yo", "s2")

    async def fake_worker(fn, *args):
        return [row, idle]

    from .. import parley_perf_trace as perf
    monkeypatch.setattr(perf, "run_in_parley_worker", fake_worker)

    class _Q(dict):
        pass

    class _R:
        query = _Q()

    async def go():
        a = _Adapter(mon)
        r1 = await route_conv.handle_list(a, _R())
        r2 = await route_conv.handle_list_gateway(a, _R())
        return r1, r2

    import json
    r1, r2 = asyncio.run(go())
    d1 = json.loads(r1.text)["data"]
    d2 = json.loads(r2.text)["data"]
    assert d1[0]["metadata"]["background"][0]["status"] == "running"
    assert "background" not in d1[1]["metadata"]
    assert d2[0]["id"] == f"parley:{CHAT}" and d2[0]["metadata"]["background"][0]["children"][0]["api_calls"] == 27
    assert "background" not in d2[1]["metadata"]


# ── register(): subagent hooks poke the live adapter ─────────────────


def test_register_wires_subagent_hooks_to_poke(monkeypatch):
    import importlib
    plugin = importlib.import_module(__package__.rsplit(".", 1)[0])
    hooks: dict = {}

    class _Ctx:
        def register_platform(self, **kw):
            return object()

        def register_hook(self, name, fn):
            hooks[name] = fn

    plugin.register(_Ctx())
    assert {"subagent_start", "subagent_stop"} <= set(hooks)
    pokes: list = []
    fake = types.SimpleNamespace(poke_background=lambda: pokes.append(threading.current_thread().name))
    monkeypatch.setattr(plugin, "_active_adapter", fake)
    t = threading.Thread(target=lambda: hooks["subagent_stop"](parent_session_id="s", child_role="leaf"),
                         name="worker-x")
    t.start(); t.join()
    hooks["subagent_start"]()
    assert pokes == ["worker-x", threading.current_thread().name]
    monkeypatch.setattr(plugin, "_active_adapter", None)
    hooks["subagent_stop"]()     # no adapter → silent no-op


def test_each_record_is_mapped_once_not_per_poll():
    other = record("deleg_tg", session_key="agent:main:telegram:dm:42", parent="sess_tg")
    reg = FakeRegistry([record(), other])
    calls = []
    mon, _ = make(reg, resolve=lambda sid: calls.append(sid) or None)
    for _ in range(4):
        mon.collect()
    assert calls.count("sess_tg") == 1
