"""Round-3 review: no stuck list future after a cancelled caller; the
record → chat map is replaced, not grown; an explicit Stop re-checks
errored lookups at once; one lookup per distinct session id."""
from __future__ import annotations

import asyncio
import sqlite3
import threading

from .. import parley_background as bg
from .test_background import CHAT, Clock, FakeRegistry, make, record
from .test_background_round2 import _flaky_resolver


def test_a_cancelled_sole_caller_does_not_strand_the_list_future():
    gate = threading.Event()

    class SlowRegistry(FakeRegistry):
        def list_async_delegations(self):
            gate.wait(2)
            return super().list_async_delegations()

    reg = SlowRegistry([record()])
    clock = Clock()
    mon, _ = make(reg, clock=clock)

    async def go():
        t = asyncio.ensure_future(mon.fresh_units())
        await asyncio.sleep(0.01)
        t.cancel()
        gate.set()
        await asyncio.sleep(0.2)       # the thread finishes after its caller left
        assert mon._list_flight is None, "a finished flight stays cached"
        clock.t += 10                  # past every cache
        await mon.fresh_units()

    asyncio.run(go())
    assert reg.list_calls == 2


def test_the_mapping_is_replaced_not_grown_without_subscribers():
    reg = FakeRegistry([record()])
    clock = Clock()
    mon, _ = make(reg, clock=clock)
    asyncio.run(mon.fresh_units())
    assert "deleg_aaaa0001" in mon._chat_by_unit
    reg.records = [record("deleg_next")]
    clock.t += 10
    asyncio.run(mon.fresh_units())
    assert set(mon._chat_by_unit) == {"deleg_next"}


def test_stop_rechecks_an_errored_lookup_immediately():
    reg = FakeRegistry([record()])
    clock = Clock()
    mon, _ = make(reg, clock=clock, resolve=_flaky_resolver([sqlite3.OperationalError("locked"), CHAT]))
    mon.apply(mon.snapshot())          # poll: error → backoff
    r = mon.stop_chat(CHAT)            # the store is fine again
    assert r["ok"] is True and r["stopped"] == 1


def test_one_lookup_per_distinct_session_id():
    rec = record(parent="sess_same")
    rec["origin_session_id"] = "sess_same"
    reg = FakeRegistry([rec])
    calls = []
    mon, _ = make(reg, resolve=lambda sid: calls.append(sid) or None)
    mon.snapshot()
    assert calls == ["sess_same"]
