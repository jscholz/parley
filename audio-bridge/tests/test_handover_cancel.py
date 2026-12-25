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

    def __init__(self, *, commands=("stop",), stops=True):
        super().__init__()
        self.commands, self.stops = list(commands), stops
        self.running = None  # (turn_id, user_message_id) of the turn the agent works on

    def routes(self, app):
        super().routes(app)
        app.router.add_get("/api/parley/commands", self._commands)

    async def _commands(self, request):
        return web.json_response({"object": "list", "data": [dict(name=n, aliases=[]) for n in self.commands]})

    async def _post(self, request):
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
