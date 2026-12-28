"""Round-2 review: ownership must fail closed and retry instead of caching
errors; compacted (user_id NULL) sessions resolve through their parents;
list snapshots are single-flight and adopt the record → chat mapping."""
from __future__ import annotations

import asyncio
import sqlite3

from .. import parley_background as bg
from .test_background import CHAT, KEY, Clock, FakeRegistry, make, record


def _flaky_resolver(results):
    """Return/raise the given results in order, then the last one forever."""
    seq = list(results)

    def resolve(sid):
        r = seq.pop(0) if len(seq) > 1 else seq[0]
        if isinstance(r, BaseException):
            raise r
        return r
    return resolve


def test_a_lookup_error_is_not_cached_and_is_retried():
    reg = FakeRegistry([record()])
    clock = Clock()
    mon, _ = make(reg, clock=clock, resolve=_flaky_resolver([sqlite3.OperationalError("database is locked"), CHAT]))
    mon.apply(mon.snapshot())
    assert mon.units_for(CHAT) == []          # not ours yet (closed)
    for _ in range(6):                        # retried within backoff
        clock.t += 5
        mon.apply(mon.snapshot())
    assert [u["id"] for u in mon.units_for(CHAT)] == ["deleg_aaaa0001"]


def test_a_not_found_lookup_is_retried_after_a_short_while():
    reg = FakeRegistry([record()])
    clock = Clock()
    mon, _ = make(reg, clock=clock, resolve=_flaky_resolver([None, CHAT]))
    mon.apply(mon.snapshot())
    assert mon.units_for(CHAT) == []
    clock.t += 60
    mon.apply(mon.snapshot())
    assert mon.units_for(CHAT) != []


def test_compacted_child_session_resolves_through_its_parents(tmp_path):
    db = tmp_path / "state.db"
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, parent_session_id TEXT)")
    conn.executemany("INSERT INTO sessions VALUES (?, ?, ?, ?)", [
        ("S1", CHAT, "parley", None),
        ("S2", None, "parley", "S1"),
        ("S3", None, "parley", "S2"),
        ("T1", "42", "telegram", None),
    ])
    conn.commit(); conn.close()
    assert bg.resolve_chat_in_store(db, "S3") == CHAT
    assert bg.resolve_chat_in_store(db, "S1") == CHAT
    assert bg.resolve_chat_in_store(db, "T1") is None
    assert bg.resolve_chat_in_store(db, "nope") is None
    try:
        bg.resolve_chat_in_store(tmp_path / "missing.db", "S1")
    except Exception:
        pass
    else:
        raise AssertionError("a missing store must raise (fail closed), not answer None")


def test_no_store_fails_closed_even_for_the_default_namespace():
    reg = FakeRegistry([record()])
    mon, _ = make(reg, can_resolve=False)
    assert mon.collect() == {}
    r = mon.stop_chat(CHAT)
    assert r["ok"] is False and r["error"] == "ownership_unverified" and reg.interrupts == []


def test_a_raising_store_check_fails_closed():
    reg = FakeRegistry([record()])
    published: list = []

    def boom():
        raise OSError("permission denied")

    mon = bg.BackgroundMonitor(publish=published.append, has_subscribers=lambda: True,
                               resolve_session_id=lambda sid: CHAT, registry=reg, can_resolve=boom)
    assert mon.collect() == {}
    assert mon.stop_chat(CHAT)["ok"] is False and reg.interrupts == []


def test_list_snapshots_are_single_flight_and_adopt_the_mapping():
    reg = FakeRegistry([record()])
    clock = Clock()
    mon, _ = make(reg, clock=clock)

    async def go():
        return await asyncio.gather(mon.fresh_units(), mon.fresh_units(), mon.fresh_units())

    a, b, c = asyncio.run(go())
    assert a == b == c and reg.list_calls == 1
    assert mon._chat_by_unit and next(iter(mon._chat_by_unit.values()))[0] == CHAT
