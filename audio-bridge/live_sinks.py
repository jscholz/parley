"""Select durable outputs once. Detached writes survive connection teardown."""
import asyncio
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Callable, Optional

import voice_protocol as vp
import agent_turn
from live_context import LiveConfig, StartContext
from live_dump import LiveDump
from live_recording import LiveRecorder

logger = logging.getLogger("live_voice")


class ClosingTasks:
    """Detached peer cleanup and writes belonging to one bridge app."""

    def __init__(self, parent=None):
        self.parent = parent
        self.pending: set[asyncio.Future] = set()

    def background(self, coro):
        task = asyncio.ensure_future(coro)
        if self.parent is not None:
            self.parent.background(task)
        self.pending.add(task)
        task.add_done_callback(self.pending.discard)
        return task

    async def drain(self, timeout=8.0):
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while pending := {t for t in self.pending if not t.done()}:
            remaining = deadline - loop.time()
            if remaining <= 0:
                logger.warning("[live] shutdown timed out with %d pending tasks: %s", len(pending),
                               [f"{t.get_name()} ({t.get_coro().__qualname__})" if isinstance(t, asyncio.Task) else "future"
                                for t in pending])
                return
            await asyncio.wait(pending, timeout=remaining)


async def complete(agent, meta, answer, verdict=None, correction="", spoken=None):
    """Update the hand-over's chat row (``live_ask``): the answer, a check's
    verdict, and for a delegation whether the call spoke the answer
    (``spoken``: yes / cut / no; set once the call knows)."""
    if not meta.get("user_message_id"):
        return
    if meta["kind"] == "check" and verdict is None:
        answer_body, _, last = answer.strip().rpartition("\n")
        if re.fullmatch(r"confirmed\W*", last.strip(), re.I):
            verdict = "confirmed"
        elif last.lower().startswith(("actually,", "not quite,")):
            verdict, correction = "corrected", last.strip()
        if verdict:
            answer = answer_body.strip()
    update = dict(meta, answer=answer) if answer else dict(meta)
    if verdict in ("confirmed", "corrected"):
        update["verdict"] = dict(kind=verdict, correction=correction)
    if spoken in ("yes", "cut", "no"):
        update["spoken"] = spoken
    await agent.append_spoken({"completion": update})


async def post_meeting_reply(url, chat, line):
    import aiohttp
    endpoint = url.rsplit("/", 1)[0] + "/lines"
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as http:
            async with http.post(endpoint, json=dict(source="agent", chat_id=chat, lines=[line])) as response:
                response.raise_for_status()
    except Exception as exc:
        logger.warning("[live] meeting reply upload failed: %s", exc)


@dataclass(frozen=True)
class CallOutputs:
    handover: bool
    capture: bool
    media: bool = False
    diagnostics: bool = False


CALL_OUTPUTS = {
    "off": CallOutputs(handover=False, capture=False),
    "text": CallOutputs(handover=True, capture=True),
    "full": CallOutputs(handover=True, capture=True, media=True, diagnostics=True),
}


def make_recorder(config: LiveConfig, proxy_url: Optional[str], chat_id: Optional[str]):
    outputs = CALL_OUTPUTS[config.save]
    if config.meeting or not config.record or not outputs.capture:
        return None

    return LiveRecorder(proxy_url or "http://127.0.0.1:3001", chat_id, text_only=not outputs.media)


@dataclass(frozen=True)
class SpokenLine:
    role: str
    item_id: str
    text: str
    interrupted: bool
    t_ms: Optional[int]
    label: str
    live_ask: Optional[dict] = None

    def row(self):
        row = dict(role=self.role, item_id=self.item_id, text=self.text, interrupted=self.interrupted)
        if self.live_ask is not None:
            row["live_ask"] = self.live_ask
        return row


@dataclass(frozen=True)
class MeetingLines:
    context: StartContext
    origin: float
    closing: ClosingTasks
    agent: Optional[agent_turn.AgentTurns]

    def now(self):
        return int((time.monotonic() - self.origin) * 1000)

    def __call__(self, line: SpokenLine):
        if line.role != "assistant" or not line.item_id:
            return
        row = line.row()
        row["item_id"] = f"{self.context.peer_id}:{line.item_id}"
        if self.agent:
            self.closing.background(self.agent.append_spoken(dict(row, at=int(time.time() * 1000))))
        else:
            row.pop("live_ask", None)
        if self.context.meeting_url:
            end = self.now()
            start = line.t_ms if line.t_ms is not None else end
            entry = dict(row, name=line.label or "Agent", t_ms=start, end_ms=max(start + 1, end))
            self.closing.background(post_meeting_reply(self.context.meeting_url, self.context.chat_id, entry))


@dataclass
class Sinks:
    handover_allowed: bool
    closing: ClosingTasks
    agent: Optional[agent_turn.AgentTurns]
    recorder: Optional[LiveRecorder]
    dump: LiveDump
    meeting: Optional[MeetingLines] = None
    keep_frames: bool = False
    keep_audio: bool = False
    lines: tuple[Callable[[SpokenLine], None], ...] = ()
    _completions: dict = field(default_factory=dict)

    @property
    def can_ask(self):
        return self.agent is not None

    async def watch_agent(self):
        await self.agent.run()

    async def ask(self, *args, **kwargs):
        return await self.agent.ask(*args, **kwargs)

    def cancel(self, meta) -> bool:
        """Withdraw the hand-over whose row meta this is (AgentTurns.cancel, by
        its call id on its connection generation)."""
        cancel = getattr(self.agent, "cancel", None)
        return bool(cancel(meta.get("call_id"), meta.get("generation"))) if cancel else False

    @property
    def diagnostics(self):
        return self.dump.active

    def record(self, *args):
        self.dump.record(*args)

    def note_stt(self, stats):
        self.dump.stt_sessions.append(stats)

    @property
    def diagnostic_start(self):
        return self.dump.start

    def stt_stats(self):
        return tuple(self.dump.stt_sessions)

    def background(self, coro):
        self.closing.background(coro)

    async def drain(self):
        await self.closing.drain()

    def close_diagnostics(self):
        self.dump.close()

    def on_open(self, announce: Callable[[], None]):
        if self.recorder:
            self.recorder.on_open = lambda _cid: announce()

    @property
    def speaker_tap(self):
        return self.speaker if self.keep_audio and self.recorder else None

    def line(self, line: SpokenLine):
        for write in self.lines:
            write(line)

    def completion(self, meta, answer, verdict=None, correction="", spoken=None):
        """Each write replaces the row's ``live_ask``, so writes for one
        hand-over go out one after another, in the order they were made."""
        if not self.agent:
            return
        uid = meta.get("user_message_id")
        previous = self._completions.get(uid)

        async def write():
            if previous is not None:
                await asyncio.gather(previous, return_exceptions=True)
            await complete(self.agent, meta, answer, verdict, correction, spoken)

        task = asyncio.ensure_future(write())
        if uid:
            self._completions[uid] = task
            task.add_done_callback(lambda t: self._completions.get(uid) is t and self._completions.pop(uid, None))
        self.background(task)

    def audio(self, pcm: bytes):
        if self.recorder and pcm:
            self.recorder.begin()
            if self.keep_audio:
                self.recorder.feed_user(pcm)

    def speaker(self, pcm: bytes):
        if self.keep_audio and self.recorder:
            self.recorder.feed_model(pcm)

    def frame(self, jpeg: bytes, t_ms: int) -> bool:
        """Store the frame if this call keeps media; say whether it may ride
        a request to the agent. Showing the camera and asking the agent about
        it is the point of a hand-over, so that does not depend on keeping a
        recording: any call that may hand over may attach what the camera
        saw (an off-the-record call hands nothing over). A frame the
        recorder had to drop is not offered either."""
        recorded = True
        if self.keep_frames and self.recorder is not None:
            recorded = self.recorder.add_frame(jpeg, t_ms)
        return self.handover_allowed and recorded

    def clock_ms(self):
        return self.recorder.t_ms() if self.recorder else int(time.monotonic() * 1000)

    def item_time(self):
        if self.meeting:
            return self.meeting.now()
        if self.recorder and self.recorder.begun:
            return self.recorder.t_ms()

    def reconnect(self, connection):
        if self.recorder:
            self.recorder.note({"reconnect": {"t_ms": self.recorder.t_ms(), "connection": connection}})

    def recording_state(self):
        rec = self.recorder
        payload = None
        if rec is None:
            payload = vp.recording("off")
        elif rec.capture_id and not rec.failed:
            payload = vp.recording("on", capture_id=rec.capture_id)
        elif rec.failed:
            payload = vp.recording("off", detail="the recording could not be started")
        return payload

    def close(self, reason, counters):
        rec, self.recorder = self.recorder, None
        if rec:
            rec.note({"counters": counters})
            self.background(rec.close(reason))


@dataclass(frozen=True)
class SinkDeps:
    agent: Callable
    recorder: Callable = make_recorder


def sinks_for(context: StartContext, deps: Optional[SinkDeps] = None, *, closing=None) -> Sinks:
    closing = closing or ClosingTasks()
    cfg = context.config
    deps = deps or SinkDeps(agent_turn.AgentTurns)
    outputs = CALL_OUTPUTS[cfg.save]
    dump = LiveDump(context.peer_id, root=cfg.dump_dir, enabled=bool(cfg.meeting) or outputs.diagnostics)
    handover = bool(cfg.meeting) or outputs.handover
    agent = None
    if handover and context.chat_id:
        agent = deps.agent(context.proxy_url or "http://127.0.0.1:3001", context.chat_id)
        if hasattr(agent, "detach"):
            agent.detach = closing.background  # a stop sent at hang-up outlives the call
    if cfg.meeting:
        meeting = MeetingLines(context, time.monotonic() - context.recorder_ms / 1000, closing, agent)
        return Sinks(True, closing, agent, None, dump, meeting, keep_frames=True, lines=(meeting,))

    recorder = None
    lines = []
    if outputs.capture and cfg.record:
        recorder = deps.recorder(cfg, context.proxy_url, context.chat_id)
        if recorder:
            lines.append(lambda line: recorder.add_line(**line.row(), t_ms=line.t_ms))
    if outputs.diagnostics:
        def log(line):
            logger.info("[live] peer %s %s said: %s%s", context.peer_id, line.role,
                        line.text[:120], "..." if len(line.text) > 120 else "")
        lines.append(log)
    return Sinks(handover, closing, agent, recorder, dump, keep_frames=outputs.media,
                 keep_audio=outputs.media, lines=tuple(lines))
