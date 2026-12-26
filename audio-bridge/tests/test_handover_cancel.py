"""A running hand-over withdrawn or changed on the call (sage_assist "Steering and
cancelling a running request").

The bridge gives Assist ``on_cancel`` (stop the agent's turn, mark the row
``cancelled``) and ``on_steer``, which always declines: the agent may fold a
mid-turn change into the running turn or run it as a separate next turn, and the
reply stream does not say which, so the bridge cannot promise ONE answer for the
call. Assist then cancels and asks again with the change; the new hand-over gets
its own row, linked to the withdrawn one (``restart_of``).

The agent's turn is stopped with the agent's own ``/stop`` command, sent like any
message, only when the agent lists it (``GET /api/parley/commands``). The withdrawn
request keeps its place until the agent ends the turn, so the next request is not
posted while the stop is on its way (a stop clears what is queued behind it)."""
import asyncio
import json

import pytest
from aiohttp import web

import agent_turn
from agent_turn import AgentTurns
from fake_realtime import FakeProxy
from fakes import serve
from sage_assist.agent import Request
from test_handover_spoken import Seq, ask, hang_up, reply_done, sage_server, settled
from test_live_voice import live_call, until

pytestmark = pytest.mark.asyncio
CHAT = "chat-1"


class StopProxy(FakeProxy):
    """A proxy whose agent lists a stop command; a posted /stop ends the running turn
    unless ``stops`` is False."""

    def __init__(self, *, commands=("stop",), stops=True, commands_status=200, stop_status=202):
        super().__init__()
        self.commands, self.stops = list(commands), stops
        self.commands_status, self.stop_status = commands_status, stop_status
        self.probes = 0
        self.probe_gate = None  # an asyncio.Event the commands probe waits for, when set
        self.post_gate = None   # an asyncio.Event other messages wait for, when set
        self.stop_gate = None   # an asyncio.Event a /stop waits for, when set
        self.running = None  # (turn_id, user_message_id) of the turn the agent works on

    def routes(self, app):
        super().routes(app)
        app.router.add_get("/api/parley/commands", self._commands)

    async def _commands(self, request):
        self.probes += 1
        if self.probe_gate is not None:
            await self.probe_gate.wait()
        if self.commands_status != 200:
            return web.json_response({"error": "upstream"}, status=self.commands_status)
        return web.json_response({"object": "list", "data": [dict(name=n, aliases=[]) for n in self.commands]})

    async def _post(self, request):
        body = await request.json()
        if body["text"] != "/stop" and self.post_gate is not None:
            await self.post_gate.wait()
        if body["text"] == "/stop" and self.stop_gate is not None:
            await self.stop_gate.wait()
        if body["text"] == "/stop" and self.stop_status not in (200, 202):
            self.posts.append(body)
            return web.json_response({"error": "down"}, status=self.stop_status)
        response = await super()._post(request)
        body = self.posts[-1]
        if body["text"] == "/stop" and self.stops and self.running:
            turn_id, umid = self.running
            self.running = None
            asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self.push(
                type="turn_end", chat_id=CHAT, turn_id=turn_id, user_message_id=umid, outcome="cancelled")))
        return response

    async def start(self, index=-1, turn_id="t1"):
        umid = self.posts[index]["user_message_id"]
        self.running = (turn_id, umid)
        await self.push(type="turn_start", chat_id=CHAT, turn_id=turn_id, user_message_id=umid)
        return umid

    def texts(self):
        return [p["text"] for p in self.posts]


def stops(proxy):
    return [p for p in proxy.posts if p["text"] == "/stop"]


# ── AgentTurns on its own ─────────────────────────────────────────────

async def with_agent(proxy, body):
    async with serve(proxy.routes) as base:
        agent = AgentTurns(base, CHAT)
        task = asyncio.create_task(agent.run())
        try:
            await body(agent)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def test_cancel_stops_the_running_turn_and_the_next_request_waits_for_its_end():
    proxy = StopProxy(stops=False)

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=dict(version=1, call_id="c1")))
        await until(lambda: len(proxy.posts) == 1)
        umid = await proxy.start()
        await proxy.push(type="reply_delta", chat_id=CHAT, message_id="ack", text="On it.")
        assert agent.cancel("c1") is True
        second = asyncio.create_task(agent.ask("Book it. Make it Friday.", 30, live_ask=dict(version=1, call_id="c2")))
        await until(lambda: stops(proxy))
        stop = stops(proxy)[0]
        assert stop["origin"] == "live_cancel" and "live_ask" not in stop and stop["user_message_id"] != umid
        await asyncio.sleep(0.05)
        # The stop is on its way: nothing is posted behind it until the turn ends.
        assert proxy.texts() == ["Book it", "/stop"] and not first.done()
        await proxy.push(type="turn_end", chat_id=CHAT, turn_id="t1", user_message_id=umid, outcome="cancelled")
        reply = await first
        assert (reply.ok, reply.cancelled, reply.text) == (False, True, "")  # the "On it." ack is no answer
        await until(lambda: len(proxy.posts) == 3)
        assert proxy.texts()[2] == "Book it. Make it Friday."
        await proxy.agent_replies("Booked for Friday.")
        assert (await second).text == "Booked for Friday."

    await with_agent(proxy, body)


async def test_a_cancel_before_the_turn_starts_stops_it_once_it_does():
    proxy = StopProxy()

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=dict(version=1, call_id="c1")))
        await until(lambda: len(proxy.posts) == 1)
        agent.cancel("c1")
        await asyncio.sleep(0.05)
        assert not stops(proxy), "nothing to stop yet: a stop now could reach an idle agent before the request"
        await proxy.start()
        assert (await first).cancelled
        assert len(stops(proxy)) == 1

    await with_agent(proxy, body)


async def test_a_request_withdrawn_while_it_waits_is_never_posted():
    proxy = StopProxy()

    async def body(agent):
        first = asyncio.create_task(agent.ask("First", 30, live_ask=dict(version=1, call_id="c1")))
        await until(lambda: len(proxy.posts) == 1)
        waiting = asyncio.create_task(agent.ask("Second", 30, live_ask=dict(version=1, call_id="c2")))
        await asyncio.sleep(0.02)
        assert agent.cancel("c2") is False  # not running: remembered
        await proxy.agent_replies("One.")
        assert (await first).text == "One."
        reply = await waiting
        assert reply.cancelled and proxy.texts() == ["First"]

    await with_agent(proxy, body)


async def test_an_agent_without_a_stop_command_is_not_sent_one():
    proxy = StopProxy(commands=("steer",))

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=dict(version=1, call_id="c1")))
        await until(lambda: len(proxy.posts) == 1)
        await proxy.start()
        agent.cancel("c1")
        reply = await asyncio.wait_for(first, 3)
        assert reply.cancelled and proxy.texts() == ["Book it"]  # "/stop" would be a prompt to it

    await with_agent(proxy, body)


async def test_a_turn_that_never_ends_releases_the_request_after_the_grace(monkeypatch):
    monkeypatch.setattr(agent_turn, "CANCEL_GRACE_S", 0.2)
    proxy = StopProxy(stops=False)

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=dict(version=1, call_id="c1")))
        await until(lambda: len(proxy.posts) == 1)
        await proxy.start()
        agent.cancel("c1")
        reply = await asyncio.wait_for(first, 2)
        assert reply.cancelled and len(stops(proxy)) == 1

    await with_agent(proxy, body)


async def test_an_answer_finished_before_the_stop_is_kept_but_still_cancelled():
    proxy = StopProxy()

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=dict(version=1, call_id="c1")))
        await until(lambda: len(proxy.posts) == 1)
        agent.feed_envelope("turn_start", dict(turn_id="t1", user_message_id=proxy.posts[0]["user_message_id"]))
        agent.feed_envelope("reply_delta", dict(message_id="a", text="Booked.", user_message_id=proxy.posts[0]["user_message_id"]))
        agent.feed_envelope("reply_final", dict(message_id="a", user_message_id=proxy.posts[0]["user_message_id"]))
        agent.feed_envelope("turn_end", dict(turn_id="t1", user_message_id=proxy.posts[0]["user_message_id"], outcome="success"))
        agent.cancel("c1")  # before ask() resumed: Assist has already withdrawn the call
        reply = await first
        assert (reply.ok, reply.cancelled, reply.text) == (False, True, "Booked.")
        assert not stops(proxy), "an ended turn is not stopped"

    await with_agent(proxy, body)


# ── races and failures (review) ───────────────────────────────────────

def la(call_id, generation=1):
    return dict(version=1, call_id=call_id, generation=generation)


async def test_a_turn_that_ends_while_the_catalogue_is_asked_is_not_stopped():
    proxy = StopProxy()
    proxy.probe_gate = asyncio.Event()

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        umid = await proxy.start()
        agent.cancel("c1", 1)
        await until(lambda: proxy.probes == 1)
        await proxy.push(type="reply_delta", chat_id=CHAT, message_id="a", text="Booked.", user_message_id=umid)
        await proxy.push(type="reply_final", chat_id=CHAT, message_id="a", user_message_id=umid)
        await proxy.push(type="turn_end", chat_id=CHAT, turn_id="t1", user_message_id=umid, outcome="success")
        await asyncio.sleep(0.05)
        proxy.probe_gate.set()
        reply = await asyncio.wait_for(first, 3)
        assert reply.cancelled and reply.text == "Booked."
        await asyncio.sleep(0.05)
        assert not stops(proxy), "the turn had ended: a stop now would hit an idle agent or the next turn"

    await with_agent(proxy, body)


async def test_the_grace_runs_from_the_stop_not_from_the_cancel(monkeypatch):
    monkeypatch.setattr(agent_turn, "CANCEL_GRACE_S", 0.4)
    proxy = StopProxy(stops=False)

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        agent.cancel("c1", 1)
        await asyncio.sleep(0.3)
        await proxy.start()  # the turn starts late; the stop goes now
        await until(lambda: stops(proxy))
        await asyncio.sleep(0.25)  # past the cancel's grace, inside the stop's
        assert not first.done(), "released while the stop was still on its way"
        reply = await asyncio.wait_for(first, 2)
        assert reply.cancelled

    await with_agent(proxy, body)


async def test_a_failing_catalogue_is_not_no_stop_command(monkeypatch):
    monkeypatch.setattr(agent_turn, "CANCEL_GRACE_S", 5)
    proxy = StopProxy(commands_status=502, stops=False)

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        umid = await proxy.start()
        agent.cancel("c1", 1)
        await until(lambda: proxy.probes >= 1)
        await asyncio.sleep(0.1)
        assert not first.done(), "released on top of a turn that is still running"
        await proxy.push(type="turn_end", chat_id=CHAT, turn_id="t1", user_message_id=umid, outcome="success")
        assert (await asyncio.wait_for(first, 2)).cancelled
        assert agent._can_stop is None, "asked again next time"

    await with_agent(proxy, body)


async def test_a_stop_that_cannot_be_delivered_does_not_hold_the_next_request(monkeypatch):
    monkeypatch.setattr(agent_turn, "CANCEL_GRACE_S", 5)
    proxy = StopProxy(stop_status=503, stops=False)

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        await proxy.start()
        agent.cancel("c1", 1)
        reply = await asyncio.wait_for(first, 1)
        assert reply.cancelled and len(stops(proxy)) == 1

    await with_agent(proxy, body)


async def test_only_our_own_started_turn_is_ever_stopped():
    """A foreign turn's activity (tool, typing, status: no message id) before ours
    started must not make a cancel stop anything: the stop would end the other turn."""
    proxy = StopProxy(stops=False)

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        await proxy.push(type="turn_start", chat_id=CHAT, turn_id="f", user_message_id="umsg_typed")
        for kind in ("tool_call", "tool_result", "typing", "status"):
            await proxy.push(type=kind, chat_id=CHAT, message_id="x")
        agent.cancel("c1", 1)
        await asyncio.sleep(0.2)
        assert not stops(proxy), "the running turn is someone else's"
        await proxy.push(type="turn_end", chat_id=CHAT, turn_id="f", user_message_id="umsg_typed", outcome="success")
        umid = await proxy.start()  # now ours runs: that one may be stopped
        await until(lambda: stops(proxy))
        await proxy.push(type="turn_end", chat_id=CHAT, turn_id="t1", user_message_id=umid, outcome="cancelled")
        assert (await asyncio.wait_for(first, 2)).cancelled

    await with_agent(proxy, body)


async def test_an_agent_without_turn_brackets_is_never_stopped(monkeypatch):
    monkeypatch.setattr(agent_turn, "CANCEL_GRACE_S", 0.3)
    proxy = StopProxy()

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        await proxy.push(type="tool_call", chat_id=CHAT, message_id="tc")
        await proxy.push(type="reply_delta", chat_id=CHAT, message_id="a", text="Working on it")
        agent.cancel("c1", 1)
        assert (await asyncio.wait_for(first, 2)).cancelled
        assert not stops(proxy)

    await with_agent(proxy, body)


async def test_an_agent_without_turn_brackets_that_already_answered_is_not_stopped(monkeypatch):
    monkeypatch.setattr(agent_turn, "QUIET_AFTER_REPLY_S", 0.3)
    proxy = StopProxy()

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        await proxy.push(type="reply_delta", chat_id=CHAT, message_id="a", text="Booked.")
        await proxy.push(type="reply_final", chat_id=CHAT, message_id="a")
        await asyncio.sleep(0.05)
        agent.cancel("c1", 1)
        reply = await asyncio.wait_for(first, 2)
        assert reply.cancelled and reply.text == "Booked."
        assert not stops(proxy)

    await with_agent(proxy, body)


async def test_withdrawn_ids_belong_to_one_connection_and_do_not_leak():
    proxy = StopProxy()

    async def body(agent):
        first = asyncio.create_task(agent.ask("First", 30, live_ask=la("c0")))
        await until(lambda: len(proxy.posts) == 1)
        waiting = asyncio.create_task(agent.ask("Second", 30, live_ask=la("c1", 1)))
        await asyncio.sleep(0.02)
        agent.cancel("c1", 1)
        waiting.cancel()  # the connection that asked went away
        await asyncio.gather(waiting, return_exceptions=True)
        agent.cancel("c7", 1)  # nobody asked c7: nothing to remember
        await proxy.agent_replies("Zero.")
        await first
        # A later connection reuses both ids: they are new requests.
        for n, cid in enumerate(("c1", "c7")):
            again = asyncio.create_task(agent.ask(f"Again {cid}", 30, live_ask=la(cid, 2)))
            await until(lambda: len(proxy.posts) == 2 + n)
            await proxy.agent_replies("Yes.")
            assert (await again).ok
        assert not agent._withdrawn and not agent._waiting

    await with_agent(proxy, body)


async def test_a_cancel_during_a_failed_post_is_still_a_cancel():
    proxy = StopProxy()
    proxy.post_status, proxy.post_gate = 502, asyncio.Event()

    async def body(agent):
        posting = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: agent._turn is not None)
        agent.cancel("c1", 1)
        proxy.post_gate.set()
        reply = await posting
        assert reply.cancelled

    await with_agent(proxy, body)


async def test_hanging_up_mid_cancel_still_sends_a_best_effort_stop():
    """Hung up right after the cancel, before the request itself sent the stop: the
    stop still goes, once, and the request's place is held until it is delivered."""
    proxy = StopProxy(stops=False)

    async def body(agent):
        agent._can_stop = True  # known from an earlier read of the catalogue
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        await proxy.start()
        await until(lambda: agent._turn.lifecycle)
        agent.cancel("c1", 1)
        first.cancel()  # in the same tick: the request never got to send its stop
        await asyncio.gather(first, return_exceptions=True)
        assert len(stops(proxy)) == 1

    await with_agent(proxy, body)


async def test_a_stop_in_flight_at_hang_up_is_not_doubled_and_lands_before_the_next_request():
    proxy = StopProxy(stops=False)
    proxy.stop_gate = asyncio.Event()

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1", 1)))
        await until(lambda: len(proxy.posts) == 1)
        await proxy.start()
        agent.cancel("c1", 1)
        await until(lambda: agent._turn is not None and agent._turn.stop == "sending")
        first.cancel()  # a reconnect drops the connection that asked
        nxt = asyncio.create_task(agent.ask("Next", 30, live_ask=la("c9", 2)))
        await asyncio.sleep(0.1)
        assert proxy.texts() == ["Book it"], "nothing is posted while the stop is on its way"
        proxy.stop_gate.set()
        await asyncio.gather(first, return_exceptions=True)
        await until(lambda: len(proxy.posts) == 3)
        assert proxy.texts() == ["Book it", "/stop", "Next"]
        await proxy.agent_replies("Next done.")
        assert (await nxt).ok

    await with_agent(proxy, body)


async def test_hanging_up_before_the_turn_started_sends_no_stop():
    proxy = StopProxy()

    async def body(agent):
        agent._can_stop = True
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        agent.cancel("c1", 1)
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        await asyncio.sleep(0.1)
        assert not stops(proxy), "it may not have started: a stop could reach an idle agent or another turn"

    await with_agent(proxy, body)


async def test_one_hard_cap_from_the_cancel_whatever_the_posts_take(monkeypatch):
    monkeypatch.setattr(agent_turn, "CANCEL_GRACE_S", 0.3)
    proxy = StopProxy(stops=False)
    proxy.stop_gate = asyncio.Event()

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        agent.cancel("c1", 1)
        start = asyncio.get_running_loop().time()
        await asyncio.sleep(0.25)
        await proxy.start()  # late: the stop starts just inside the grace
        await asyncio.sleep(0.2)
        proxy.stop_gate.set()  # ...and takes a while to deliver
        await asyncio.wait_for(first, 3)
        held = asyncio.get_running_loop().time() - start
        assert held <= agent_turn.cancel_hold_s() + 0.15, held

    await with_agent(proxy, body)


async def test_hanging_up_without_a_cancel_stops_nothing():
    proxy = StopProxy()

    async def body(agent):
        first = asyncio.create_task(agent.ask("Book it", 30, live_ask=la("c1")))
        await until(lambda: len(proxy.posts) == 1)
        await proxy.start()
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        await asyncio.sleep(0.1)
        assert not stops(proxy)

    await with_agent(proxy, body)


# ── through a call (client-side Assist) ───────────────────────────────

def outputs(server):
    return [json.loads(e["item"]["output"]) for e in server.sent("conversation.item.create")
            if e["item"]["type"] == "function_call_output"]


async def running(link, cid="c"):
    await until(lambda: cid in link.assist.running and cid in link.asking
                and link.asking[cid].get("user_message_id"))
    return link.assist.running[cid][0]


async def withdraw(link, cid="c"):
    """What Assist does for a ``cancel`` decision (and after a declined steer): call
    on_cancel, send sage.cancel, and drop whatever the agent still returns."""
    await link.assist._abandon(cid)  # noqa: SLF001 — the library's one withdraw routine


async def test_the_hooks_are_given_to_assist_in_a_call(monkeypatch):
    server, proxy = sage_server(monkeypatch, "client"), StopProxy()
    async with live_call(server, proxy) as call:
        link = call.session.link
        assert link.assist.on_cancel == link.cancel and link.assist.on_steer == link.steer


async def test_a_meeting_gets_neither_hook(monkeypatch):
    from test_sage2 import ROOT, server_for
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    server.trace[1]["session"]["sage"].update(assists="client", speak="never")
    async with live_call(server, meeting="Atlas") as call:
        link = call.session.link
        assert link.assist.on_cancel is None and link.assist.on_steer is None


async def test_cancel_stops_the_turn_marks_the_row_and_the_late_answer_is_never_spoken(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch, "client"), StopProxy(stops=False), Seq()
    async with live_call(server, proxy) as call:
        link = call.session.link
        await ask(server, proxy, seq)
        await running(link)
        umid = await proxy.start()
        await withdraw(link)
        await until(lambda: stops(proxy))
        assert [e["target"] for e in server.sent("sage.cancel")] == ["c"]
        # The agent finishes its answer anyway, before the stop lands.
        await proxy.push(type="reply_delta", chat_id=CHAT, message_id="ans", text="Booked.", user_message_id=umid)
        await proxy.push(type="reply_final", chat_id=CHAT, message_id="ans", user_message_id=umid)
        await proxy.push(type="turn_end", chat_id=CHAT, turn_id="t1", user_message_id=umid, outcome="success")
        row, = await settled(proxy)
        assert row["user_message_id"] == umid and row["cancelled"] is True
        assert "spoken" not in row and row.get("answer") == "Booked."  # in the chat, never on the call
        await asyncio.sleep(0.1)
        assert outputs(server) == [] and not server.sent("sage.inject")[1:]
        assert [e["state"] for e in call.of("live-delegation")] == ["started", "cancelled"]
        assert link.asking == {} and "c" not in link.assist.running


async def test_a_declined_steer_records_the_change_and_the_new_hand_over_links_the_old_row(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch, "client"), StopProxy(), Seq()
    async with live_call(server, proxy) as call:
        link = call.session.link
        await ask(server, proxy, seq)
        request = await running(link)
        old = await proxy.start()
        # Assist: steer decision -> on_steer -> False -> withdraw -> delegate "steer_restart".
        assert link.steer(request, "make it Friday") is False
        await withdraw(link)
        link.decision(dict(type="assist.decision", utterance_id="u2", decision="delegate", reason="steer_restart",
                           query="What is on tomorrow? make it Friday", call_id="c"))
        new = asyncio.create_task(link.ask(Request(call_id="c2", query="What is on tomorrow? make it Friday",
                                                   utterance_id="u2")))
        row, = await settled(proxy)
        assert row["user_message_id"] == old and row["cancelled"] is True and row["steered"] == ["make it Friday"]
        await until(lambda: len(proxy.posts) == 3)
        assert proxy.texts()[1] == "/stop"
        restart = proxy.posts[2]
        assert restart["live_ask"]["restart_of"] == old and restart["user_message_id"] != old
        await proxy.agent_replies("Friday is free.")
        assert await new == "Friday is free."
        # One answer for the new call id; nothing for the withdrawn one.
        assert link.answers.keys() == {"c2"} and link.restarts == {}


async def test_steer_and_cancel_decisions_are_logged_without_touching_hand_over_state(monkeypatch, caplog):
    server, proxy = sage_server(monkeypatch, "client"), StopProxy()
    caplog.set_level("INFO")
    async with live_call(server, proxy) as call:
        link = call.session.link
        link.decision(dict(type="assist.decision", utterance_id="u2", decision="steer", reason="supervisor",
                           query="make it Friday", call_id="c", text="make it Friday"))
        link.decision(dict(type="assist.decision", utterance_id="u3", decision="cancel", reason="supervisor",
                           query="", call_id="c"))
        # A restart for a call the bridge no longer tracks still hands over, unlinked.
        link.decision(dict(type="assist.decision", utterance_id="u4", decision="delegate", reason="steer_restart",
                           query="q", call_id="gone"))
        assert link.requests == {"u4": "q"} and link.restarts == {}
        assert "[assist] steer (supervisor) utterance=u2 call=c" in caplog.text
        assert "[assist] cancel (supervisor) utterance=u3 call=c" in caplog.text


async def test_hanging_up_after_a_cancel_cleans_up_and_keeps_the_mark(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch, "client"), StopProxy(stops=False), Seq()
    async with live_call(server, proxy) as call:
        link = call.session.link
        await ask(server, proxy, seq)
        await running(link)
        await proxy.start()
        await withdraw(link)
        await until(lambda: stops(proxy))
        await hang_up(call)
        row, = await settled(proxy)
        assert row["cancelled"] is True and "spoken" not in row and "answer" not in row
        assert link.asking == {}


async def test_hanging_up_mid_hand_over_without_a_cancel_stops_nothing(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch, "client"), StopProxy(), Seq()
    async with live_call(server, proxy) as call:
        link = call.session.link
        # A server that says which reply spoke what (so "not spoken" is known).
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="model"), text="Sure.", reply_id="r0"))
        await ask(server, proxy, seq)
        await running(link)
        await proxy.start()
        await hang_up(call)
        row, = await settled(proxy)
        assert row["spoken"] == "no" and "cancelled" not in row
        assert not stops(proxy) and link.asking == {}


async def test_a_cancel_that_lands_after_the_answer_came_back_still_marks_the_row(monkeypatch):
    """Assist sends sage.cancel before it calls on_cancel: the answer can come back in
    between. The row is then a withdrawn hand-over (not "not spoken"), nothing is
    stopped, and a steer restart still links the new row to it."""
    server, proxy, seq = sage_server(monkeypatch, "client"), StopProxy(), Seq()
    async with live_call(server, proxy) as call:
        link = call.session.link
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="model"), text="Sure.", reply_id="r0"))
        await ask(server, proxy, seq)
        request = await running(link)
        umid = proxy.posts[0]["user_message_id"]
        await proxy.agent_replies("Booked.")
        await until(lambda: "c" not in link.asking)
        assert link.steer(request, "make it Friday") is False
        link.cancel(request)
        link.decision(dict(type="assist.decision", utterance_id="u2", decision="delegate", reason="steer_restart",
                           query="q", call_id="c"))
        assert link.restarts == {"u2": umid}
        await hang_up(call)
        await asyncio.sleep(0.1)
        rows = [r for r in await settled(proxy) if r["user_message_id"] == umid]
        assert rows[-1]["cancelled"] is True and "spoken" not in rows[-1] and rows[-1]["steered"] == ["make it Friday"]
        assert all("spoken" not in r for r in rows)
        assert not stops(proxy)
