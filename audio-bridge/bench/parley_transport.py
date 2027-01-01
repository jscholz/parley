"""Single-session private bridge for sage_bench. No production listener or proxy."""
import asyncio
from dataclasses import asdict
import json
import logging
import os
import secrets
import sys
import time
from collections import Counter, defaultdict
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

import aiohttp
import numpy as np
from aiohttp import web
from scipy.io import wavfile

import agent_turn
import meeting_socket as bridge
from agent_turn import AgentReply
from bench.cancelled import CANCELLED, prepare, webrtc_options
from bench.playout import Playout
from config import voice_config_from_env
from live_assist import BridgeLink
from live_voice import LiveSession
from sage_bench import runner
from sage_bench.metrics import failures
from sage_bench.scenario import load
from sage_bench.speech import RATE
from sage_bench.transport import normalize
from sage_bench.tts import PiperCommand

FRAME = RATE // 50
SAGE = "ws://127.0.0.1:18080/v1/realtime"


class ScriptedAgent:
    """Stands in for AgentTurns: no reply stream and no writes."""

    def __init__(self, owner):
        self.owner = owner

    async def run(self):
        await asyncio.Future()

    async def append_spoken(self, *args):
        pass

    async def ask(self, prompt, timeout, *, attachments, live_ask):
        return AgentReply(True, await self.owner.asked(live_ask))


class MeetingTransport:
    agent_module = agent_turn
    echo = "raw"

    def __init__(self, url):
        if url != SAGE:
            raise ValueError("Only the health-checked local Sage instance is supported")
        self.fifo = Playout()
        self.queue = asyncio.Queue()
        self.pending = {}
        self.generated = Counter()
        self.done = {}
        self.ids = {}
        self.ack = set()
        self.reported = defaultdict(lambda: -1)
        self.audio = defaultdict(bytearray)
        self.trace = []
        self.stack = ExitStack()

    def emit(self, event):
        self.trace.append(dict(t=round(time.monotonic()-self.start, 4), **event))
        self.queue.put_nowait(event)

    def observe(self, raw):
        kind = raw["type"]
        if kind == "error":
            self.emit(dict(type="upstream_error", code=(raw.get("error") or {}).get("code")))
            return
        if kind == "sage.unit":   # per-second listener evidence (near_end, coherence, …), for diagnosis only
            self.trace.append(dict(raw, t=round(time.monotonic()-self.start, 4)))
            return
        if kind == "response.function_call_arguments.done":
            return  # Only actual AgentTurns requests should launch answer timers.
        event = normalize(raw)
        if not event:
            return
        if event["type"] == "audio":
            self.generated[event["reply_id"]] += len(event["pcm"])
            self.trace.append(dict(type="delta_in", t=round(time.monotonic()-self.start, 4), reply_id=event["reply_id"],
                                   samples=len(event["pcm"]), total=self.generated[event["reply_id"]]))
        elif event["type"] == "done":
            self.trace.append(dict(raw, t=time.monotonic()-self.start))
            self.done[event["reply_id"]] = event
        elif event["type"] == "cleared":
            self.trace.append(dict(t=time.monotonic()-self.start, **raw))
        else:
            self.emit(event)

    def instrument(self):
        owner = self
        original = LiveSession.on_provider_event
        log = BridgeLink.log

        async def observe(session, event):
            owner.session = session
            owner.observe(event)
            await original(session, event)

        def assist(link, event):
            if event["type"] == "assist.transcript":
                owner.emit(dict(event, type="submitted"))
            elif event["type"] == "assist.decision":
                owner.observe(event)
            elif event["type"] in ("assist.stripped", "assist.dropped"):
                owner.trace.append(dict(event, t=round(time.monotonic()-owner.start, 4)))
            elif event["type"] == "assist.error":
                owner.emit(dict(type="assist_error", utterance_id=event.get("utterance_id")))
            log(link, event)

        for obj, key, value in [(LiveSession, "on_provider_event", observe), (BridgeLink, "log", assist),
                                (self.agent_module, "AgentTurns", self.make_agent)]:
            self.stack.enter_context(patch.object(obj, key, value))

    def make_agent(self, proxy_url, chat_id):
        return ScriptedAgent(self)

    async def asked(self, live_ask):
        """The scenario's backend answers a hand-over (see answer_call)."""
        cid = live_ask["call_id"]
        # A check is answered by the scenario's agent like any other request (an unconditional
        # "Confirmed" here once approved a fabricated answer and hid the failure).
        self.pending[cid] = asyncio.get_running_loop().create_future()
        self.emit(dict(type="call", call_id=cid, query=live_ask.get("request"), utterance_id=live_ask.get("utterance_id")))
        return await self.pending[cid]

    async def connect(self, settings):
        if settings["input"]["echo"] != self.echo:
            raise ValueError(f"This route requires {self.echo} echo")
        self.start = time.monotonic()
        self.stack.enter_context(patch.object(runner, "BLOCK", FRAME))
        self.stack.enter_context(patch.dict(os.environ, PARLEY_LIVE_URL=SAGE, PARLEY_LIVE_ASSISTS="client"))
        self.instrument()
        path = "/" + secrets.token_hex(20)
        app = web.Application()
        self.routes(app, path)
        self.server = web.AppRunner(app)
        await self.server.setup()
        await web.TCPSite(self.server, "127.0.0.1", 0).start()
        base = f"http://127.0.0.1:{self.server.addresses[0][1]}"
        self.client = aiohttp.ClientSession()
        try:
            async with self.client.get("http://127.0.0.1:18080/api/health", timeout=4) as response:
                health = await response.json()
                if response.status != 200 or health.get("busy") is not False or health.get("conversations") != 0:
                    raise RuntimeError("Sage not idle, skipped")
            await self.handshake(base, path, settings)
            if "attention_s" in settings:
                self.session.link.set_attention(settings["attention_s"])
            self.start = time.monotonic()
        except BaseException:
            await self.close()
            raise

    def routes(self, app, path):
        spec = voice_config_from_env().stt

        async def invite(request):
            return await bridge.handle(request, self.base, spec)

        app.router.add_get(path, invite)

    async def handshake(self, base, path, settings):
        self.base = base
        self.ws = await self.client.ws_connect(base + path)
        names = settings.get("names") or ["assistant"]
        await self.ws.send_json(dict(type="start", mode="live", meeting=names[0], agentLabel=names[0],
                                     agentAliases=names[1:], chat_id="bench", capture_id="cap_1_abcdef",
                                     liveCallSave="off", muted=False, continuous_pcm=True,
                                     meetingAgentSpeak="free" if settings["speak"] == "always" else "addressed"))
        hello = await self.ws.receive_json(timeout=16)
        if hello.get("type") != "ready":
            raise RuntimeError("Private meeting handshake failed")
        self.reader = asyncio.create_task(self.read())
        self.reader.add_done_callback(lambda task: self.queue.put_nowait(task))

    async def read(self):
        async for msg in self.ws:
            if msg.type == aiohttp.WSMsgType.BINARY:
                self.fifo.append(msg.data)
                continue
            e = msg.json()
            kind, rid = e["type"], e.get("reply_id")
            if kind == "live-reply":
                self.fifo.begin(rid)
                self.ids[rid] = self.session.io.observe(reply=rid).reply_item
                if e.get("playback_ack"):
                    self.ack.add(rid)
                self.emit(dict(type="reply_start", reply_id=self.ids[rid]))
            elif kind == "live-reply-end":
                self.fifo.finish(rid)
            elif kind == "live-interrupted":
                self.fifo.cut(rid)
                item = self.ids.get(rid)
                self.emit(dict(type="cleared", reply_id=item, reason=self.done.get(item, {}).get("cause")))
            elif kind == "error" or e.get("state") in ("failed", "reconnecting", "ended"):
                raise ConnectionError("Meeting failed or reconnected")

    async def events(self):
        while True:
            event = await self.queue.get()
            if isinstance(event, asyncio.Task):
                await event
                raise ConnectionError("Meeting closed")
            if isinstance(event, asyncio.Future):
                event.set_result(None)
            else:
                yield event

    async def send_audio(self, pcm_int16, rate):
        if rate != RATE or len(pcm_int16) % FRAME:
            raise ValueError("Expected whole 20 ms frames at 24 kHz")
        for frame in pcm_int16.reshape(-1, FRAME):
            await self.ws.send_bytes(frame.astype("<i2", copy=False).tobytes())
        # Hand the bench only the next render quantum. Its queue drains before
        # another cut can arrive. Never expose upstream PCM as speaker audio.
        for rid, pcm in self.fifo.pull(len(pcm_int16)):
            item = self.ids[rid]
            self.audio[item].extend(pcm.tobytes())
            self.queue.put_nowait(dict(type="audio", reply_id=item, pcm=pcm))
        # Sage can finish generating seconds before the socket drains.
        # Delay bench after_reply scheduling until the phone has drained too.
        for item in list(self.done):
            state = self.session.io.observe(item=item)
            if state.in_flight and item not in self.ids.values():
                continue
            if not state.current and not any(
                    name == item and (self.fifo.current == rid or self.fifo.queued[rid])
                    for rid, name in self.ids.items()):
                self.emit(self.done.pop(item))
        barrier = asyncio.get_running_loop().create_future()
        self.queue.put_nowait(barrier)
        await barrier

    async def send_playback(self, reply_id, played_ms, at_sample, queued_ms):
        rid = next(i for i, name in self.ids.items() if name == reply_id)
        played = round(played_ms*24)
        queued = self.fifo.queued[rid]
        if rid in self.ack and played != self.reported[rid] and (not queued or played-self.reported[rid] >= 4800):
            await self.ws.send_json(dict(type="live-playback", reply_id=rid, played_ms=played//24,
                                         queued_ms=queued//24, at_sample=at_sample))
            self.reported[rid] = played
            self.trace.append(dict(type="playback_report", t=round(time.monotonic()-self.start, 4), reply_id=reply_id,
                                   played_ms=played//24, queued_ms=queued//24, at_sample=at_sample))

    async def answer_call(self, call_id, text):
        self.pending.pop(call_id).set_result(text)
        self.emit(dict(type="delegation_end", call_id=call_id))

    async def send_control(self, event):
        if event["type"] == "sage.inject":
            await self.session.command("sage.inject", query=event["query"], content=event["content"])
            return
        if event["type"] == "sage.mute":
            event = dict(type="meeting-mute", muted=event["on"])
        if event["type"] == "meeting-mute" and event["muted"]:
            self.fifo.cut()
        await self.ws.send_json(event)

    async def close(self):
        try:
            if hasattr(self, "ws"):
                await self.ws.close()
            await self.client.close()
            await self.server.cleanup()
        finally:
            self.stack.close()


def meeting_socket(url):
    return MeetingTransport(url)


async def main(name, route="socket"):
    from dotenv import dotenv_values
    root = Path("/tmp/parley-bench")
    offset = float(os.getenv("BENCH_LINE_OFFSET_S") or 0)
    greeting = (os.getenv("PARLEY_LIVE_GREETING") or "0").lower() in ("1", "true", "yes", "on")
    case = prepare(load(name), route, os.getenv("BENCH_IR"), offset, greeting)
    logging.disable(logging.CRITICAL)
    env = dotenv_values(os.path.join(os.path.dirname(__file__), "../../.env"))
    for key in ("PARLEY_PLATFORM_URL", "PARLEY_PLATFORM_TOKEN", "DEEPGRAM_API_KEY"):
        os.environ[key] = env[key]
    if env.get("PARLEY_LIVE_DECIDER_URL"):
        os.environ.setdefault("PARLEY_LIVE_DECIDER_URL", env["PARLEY_LIVE_DECIDER_URL"])
    os.environ.setdefault("PARLEY_LIVE_DECIDER_MODEL", "gpt-6-sol")
    if route == "socket":
        transport = meeting_socket(SAGE)
    else:
        from bench.webrtc_transport import WebRTCTransport
        mode, cancelled = webrtc_options(route)
        transport = WebRTCTransport(SAGE, mode, echo_cancelled=cancelled)

    result = await runner.run(case, transport, tts=PiperCommand(cache=root/"tts"))
    if route != "socket":
        root /= route
        transport.annotate(result, case)
    folder = root / Path(name).stem
    folder.mkdir(exist_ok=True, parents=True)
    for i, (rid, r) in enumerate(result["reply_completeness"].items()):
        n = transport.generated[rid]
        r["generated_seconds"] = n/RATE
        played = round(r["played_seconds"] * RATE)
        r["ratio"] = played/n if n else None
        r["wav"] = f"reply-{i+1}.wav"
        wavfile.write(folder/r["wav"], RATE, np.frombuffer(transport.audio[rid], "<i2", count=played))
    for stats in transport.session.sinks.stt_stats():
        transport.trace.append(dict(type="stt_input", t=time.monotonic()-transport.start, **asdict(stats)))
    result.update(scenario=Path(name).stem, line_offset_s=offset, events=transport.trace, drops=transport.fifo.drops, underruns=transport.fifo.underruns,
                  failures=failures(result, case.get("expect", {})))
    result["failures"] += result.get("handover", {}).get("failures", [])
    if route == CANCELLED:
        result["cancelled"] = transport.summarize_cancelled(result, restarts=int("restart_at" in case))
        result["failures"] += result["cancelled"]["failures"]
    (folder/"result.json").write_text(json.dumps(result, indent=2))
    durations = ", ".join(f"{r['played_seconds']:.2f}/{r['generated_seconds']:.2f}"
                          for r in result["reply_completeness"].values())
    latency = ", ".join(f"{t:.2f}" for t in result["decision_latency"])
    spoken = ", ".join("missing" if t is None else f"{t:.2f}" for t in result["handover_to_spoken"].values())
    print(name, "FAIL" if result["failures"] else "PASS", result["false_interrupts"],
          f"{result['barge_ins_caught']}/{result['barge_ins_attempted']}", durations or "-",
          spoken or "-", latency or "-", sep=" | ", flush=True)
    if route == CANCELLED:
        c = result["cancelled"]
        print(name, f"echo={c['echo']}", "warm-up units {warmup_true}/{warmup_false}/{warmup_absent}".format(**c["units"]),
              f"dropped={c['warmup_dropped']}", f"leaked={len(c['leaked_lines'])}", f"resets={len(c['resets'])}",
              sep=" | ", file=sys.stderr, flush=True)
    if "handover" in result:
        h = result["handover"]
        print(name, f"save={result.get('call_save')}", f"handovers={h['count']}", json.dumps(h["outcomes"]),
              "silenced " + (", ".join(f"{x['played_s']:.2f}s {x['text']!r}" for x in h.get("silenced", ())) or "0"),
              "answer-to-speech " + (", ".join("missing" if x["answer_to_speech_s"] is None else f"{x['answer_to_speech_s']:.2f}"
                                               for x in h["handovers"]) or "-"),
              f"rows={len(result['rows'])}", "chat-once " + (", ".join(str(x["answer_reached_chat_once"])
                                                                        for x in h["handovers"]) or "-"),
              f"connections={json.dumps(result['isolation']['connections'])}", sep=" | ", file=sys.stderr, flush=True)
    for error in result["failures"]:
        print(name, error, file=sys.stderr)
    return int(bool(result["failures"]))


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main(*sys.argv[1:])))
