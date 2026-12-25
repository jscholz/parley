"""Private aiortc browser for sage_bench. No external signaling or captures."""
import asyncio
import json
import os
import time
from collections import deque
from fractions import Fraction
from unittest.mock import patch

import aiortc
import av
import numpy as np

import live_protocol
import live_stt
import live_voice
import agent_turn
import signaling
from bench.cancelled import AudioRoute, DropLog, summarize
from bench.parley_transport import FRAME, RATE, MeetingTransport, runner, voice_config_from_env
from bench.webrtc_dump import WebRTCDump
from bench.playout import BrowserProgress, Speaker


class Microphone(aiortc.AudioStreamTrack):
    def __init__(self, dump):
        self.dump = dump
        super().__init__()
        self.blocks = deque()
        self.pts = 0
        self.origin = None

    async def recv(self):
        if self.origin is None:
            self.origin = time.monotonic()
        await asyncio.sleep(max(0, self.origin + self.pts / 48000 - time.monotonic()))
        pcm, source = self.blocks.popleft() if self.blocks else (np.zeros(FRAME, np.int16), None)
        frame = av.AudioFrame.from_ndarray(pcm.repeat(2)[None, :], format="s16", layout="mono")
        frame.pts, frame.sample_rate, frame.time_base = self.pts, 48000, Fraction(1, 48000)
        if self.dump:
            self.dump.capture(frame, source)
        self.pts += 960
        return frame


class WebRTCTransport(MeetingTransport):
    agent_module = agent_turn

    def __init__(self, url, mode, echo_cancelled=False):
        super().__init__(url)
        if mode not in ("meeting", "call") or (echo_cancelled and mode != "call"):
            raise ValueError(mode)
        self.mode = mode
        # A phone that cancels its own echo: echoCancelled in the offer, its
        # live-audio-route reports, and the record of what the bridge did.
        self.echo_cancelled = echo_cancelled
        self.echo = "cancelled" if echo_cancelled else "raw"
        self.route = "webrtc-" + mode + ("-cancelled" if echo_cancelled else "")
        self.audio_route = AudioRoute() if echo_cancelled else None
        self.negotiated = []
        self.dropped = []
        self.speaker = Speaker(float(os.getenv("BENCH_PLAYOUT_MS", 80)))
        self.ready = asyncio.Event()
        root = os.getenv("PARLEY_LIVE_DUMP_DIR")
        self.dump = WebRTCDump(root) if root else None
        self.next_play = None
        self.mic = Microphone(self.dump)
        self.completed = {}
        self.timer = self.listener = self.peer_id = None
        self.browser = BrowserProgress()
        self.cut = {}
        self.unmarked = None

    def observe(self, raw):
        super().observe(raw)
        if raw["type"] == "output_audio_buffer.cleared":
            self.cut[self.session.playout_item] = raw.get("reason")
        if raw["type"] == "sage.reply.done":
            self.completed.update(self.done)
        if raw["type"] == "input_audio_buffer.speech_started":
            self.trace.append(dict(raw, t=time.monotonic()-self.start))

    def routes(self, app, path):
        app.router.add_post(path + "/offer", signaling.handle_offer)
        app.router.add_post(path + "/close", signaling.handle_close)

    def instrument(self):
        super().instrument()
        # Opus can carry a short tail in packets sourced from silence.
        # Include these in the room, without counting silence as reply time.
        if self.dump:
            self.dump.instrument(self.stack)
        mix = runner.Microphone.mix

        def render(room, played, near, **timing):
            if self.unmarked is not None:
                played = self.unmarked / 32768
                self.unmarked = None
            if self.dump:
                self.dump.render(played, self.next_play)
                self.next_play = None
            return mix(room, played, near, **timing)

        self.stack.enter_context(patch.object(runner.Microphone, "mix", render))
        original = live_voice.LiveSession.sent_frame
        send = live_voice.LiveSession.send_provider

        def mark(session, item, pcm, **kwargs):
            # PCMTrack PTS includes continuous silence. aiortc normalizes the
            # decoded RTP timeline to zero, at twice the bridge sample rate.
            pts, now = session.io.observe().samples * 2, time.monotonic()
            self.speaker.mark(pts, item, now)
            if self.dump:
                self.dump.sent(pts, item, now, session.input_samples)
            original(session, item, pcm, **kwargs)

        async def forwarded(session, event):
            ok = await send(session, event)
            if ok and (event["type"] == "sage.playback" or (self.echo_cancelled and event["type"] == "sage.input.reset")):
                self.trace.append(dict(event, t=time.monotonic()-self.start))
            return ok

        self.stack.enter_context(patch.object(live_voice.LiveSession, "sent_frame", mark))
        self.stack.enter_context(patch.object(live_voice.LiveSession, "send_provider", forwarded))
        if self.echo_cancelled:
            update = live_protocol.session_update

            def negotiated(*args, **kwargs):
                self.negotiated.append(kwargs.get("echo"))
                return update(*args, **kwargs)

            def dropped(text):
                self.dropped.append(dict(t=round(time.monotonic()-self.start, 3), text=text))

            self.stack.enter_context(patch.object(live_protocol, "session_update", negotiated))
            self.stack.enter_context(patch.object(live_stt, "logging", DropLog(dropped)))

    async def handshake(self, base, path, settings):
        self.base = base + path
        self.stack.enter_context(patch.object(signaling, "_PROXY_URL", base))
        self.stack.enter_context(patch.object(signaling, "_VOICE_CONFIG", voice_config_from_env()))
        self.pc = aiortc.RTCPeerConnection(aiortc.RTCConfiguration(iceServers=[]))
        self.pc.addTrack(self.mic)
        self.channel = self.pc.createDataChannel("events")
        self.channel.on("message", self.message)

        @self.pc.on("track")
        def listen(remote):
            self.listener = asyncio.create_task(self.receive(remote))
            self.listener.add_done_callback(self.queue.put_nowait)

        await self.pc.setLocalDescription(await self.pc.createOffer())
        names = settings.get("names") or ["assistant"]
        offer = dict(type="offer", mode="live", sdp=self.pc.localDescription.sdp,
                     chat_id="bench", liveCallSave="off", echoCancelled=self.echo_cancelled,
                     agentLabel=names[0], agentAliases=names[1:])
        if self.mode == "meeting":
            offer.update(meeting=names[0], capture_id="cap_1_abcdef", recorder_ms=0,
                         meetingAgentSpeak="free" if settings["speak"] == "always" else "addressed")
        elif settings["speak"] != "always":
            raise ValueError("Addressed meetings require webrtc-meeting")
        async with self.client.post(self.base + "/offer", json=offer) as response:
            response.raise_for_status()
            answer = await response.json()
        self.peer_id = answer["peer_id"]
        await self.pc.setRemoteDescription(aiortc.RTCSessionDescription(answer["sdp"], answer["type"]))
        await asyncio.wait_for(self.ready.wait(), 16)
        # The element has been playing silence during signaling. Do not
        # replay that backlog when the scenario clock starts.
        self.speaker.frames.clear()
        if not self.session.wants_playback:
            raise RuntimeError("Missing bridge frame markers")
        if self.audio_route:
            # The phone reports its output once the channel is up: this only records it.
            self.send_route(self.audio_route.first())

    async def receive(self, remote):
        while True:
            frame = await remote.recv()
            now = time.monotonic()
            if frame.sample_rate != 48000 or frame.samples != 960:
                raise ValueError("Expected 20 ms Opus")
            pcm = frame.to_ndarray().reshape(FRAME, -1).mean(axis=1).astype("<i2")
            if self.dump:
                self.dump.delivered(frame.pts, now, pcm)
            self.speaker.receive(frame.pts, pcm, now)

    def message(self, raw):
        event = json.loads(raw)
        kind = event.get("type")
        if kind == "listening":
            self.ready.set()
        if event.get("state") in ("failed", "reconnecting", "ended") or kind == "error":
            self.queue.put_nowait(dict(type="error", reason="WebRTC session failed"))
        if kind not in ("live-playout", "live-interrupted"):
            return
        if self.timer:
            self.timer.cancel()
        if kind == "live-interrupted":
            if self.browser.reply:
                self.progress(interrupted=True)
            self.cut.setdefault(self.browser.reply, "live-interrupted")
            self.browser.reply = None
            return
        self.browser.mark(event, time.monotonic())
        self.progress()

    def progress(self, drained=False, interrupted=False):
        if self.channel.readyState != "open":
            return
        now = time.monotonic()
        report, retry = self.browser.progress(now, drained, interrupted)
        if report:
            self.channel.send(json.dumps(report))
            self.trace.append(dict(report, type="playback_report", t=now-self.start))
        if retry:
            self.timer = asyncio.get_running_loop().call_later(retry, self.progress, True)

    def send_route(self, report):
        if self.channel.readyState == "open":
            self.channel.send(json.dumps(report))
            self.trace.append(dict(report, t=round(time.monotonic()-self.start, 4)))

    async def send_control(self, event):
        if self.audio_route and event["type"] == "sage.input.reset":
            # restart_at: the runner has restarted the simulated canceller. On a
            # phone that is an output change; the phone reports it (debounced)
            # and the BRIDGE sends sage.input.reset. The runner's own reset is
            # not forwarded, so the server gets exactly one.
            self.trace.append(dict(type="canceller_restart", t=round(time.monotonic()-self.start, 4)))
            delay, report = self.audio_route.change()
            asyncio.get_running_loop().call_later(delay, self.send_route, report)
            return
        await super().send_control(event)

    async def send_playback(self, *args):
        pass  # Browser reports are driven by markers, independent of actual playout.

    async def send_audio(self, pcm_int16, rate):
        if rate != RATE or len(pcm_int16) != FRAME:
            raise ValueError("Expected a 20 ms mic block")
        self.mic.blocks.append((pcm_int16, len(self.dump.played)-1 if self.dump else None))
        # Clear before handing over the next quantum. RTP already in flight
        # still reaches the speaker, even after the bridge flushes its track.
        for rid, reason in self.cut.items():
            self.emit(dict(type="cleared", reply_id=rid, reason=self.completed.get(rid, {}).get("cause") or reason))
        self.cut.clear()
        block = self.speaker.pull(time.monotonic())
        if block:
            rid, pcm = block
            if rid is None:
                self.unmarked = pcm
            else:
                if self.dump:
                    self.next_play = self.dump.reply[self.speaker.last_pts]
                if not self.audio[rid]:
                    self.emit(dict(type="reply_start", reply_id=rid))
                self.audio[rid].extend(pcm.tobytes())
                self.queue.put_nowait(dict(type="audio", reply_id=rid, pcm=pcm))
        for rid in list(self.done):
            if not self.session.io.queued_frames() and not self.speaker.pending[rid]:
                self.emit(self.done.pop(rid))
        barrier = asyncio.get_running_loop().create_future()
        self.queue.put_nowait(barrier)
        await barrier

    async def close(self):
        try:
            if self.peer_id:
                async with self.client.post(self.base + "/close", json=dict(peer_id=self.peer_id)) as resp:
                    resp.raise_for_status()
            if hasattr(self, "pc"):
                await self.pc.close()
            if self.timer:
                self.timer.cancel()
            if self.listener:
                self.listener.cancel()
                await asyncio.gather(self.listener, return_exceptions=True)
        finally:
            await super().close()
            if self.dump and self.peer_id and self.dump.played:
                self.dump.save(self.peer_id, self.session.sinks.diagnostic_start)

    def annotate(self, result):
        result.update(device_ms=self.speaker.delay*1000, route=self.route)
        for rid in self.generated.keys() | self.completed.keys() | self.done.keys():
            result["reply_completeness"].setdefault(rid, dict(played_seconds=0))
        for rid, reply in result["reply_completeness"].items():
            done = self.done.get(rid, self.completed.get(rid, {}))
            delays = self.speaker.delays[rid][:round(reply["played_seconds"]*50)]
            reply.update(cause=done.get("cause"), evidence=done.get("evidence"), reason=done.get("reason"),
                         delays_ms=delays, median_ms=float(np.median(delays)) if delays else None,
                         p95_ms=float(np.percentile(delays, 95)) if delays else None)

    def summarize_cancelled(self, result, *, restarts):
        stats = list(self.session.sinks.stt_stats())
        echo = self.negotiated[-1] if self.negotiated else None
        return summarize(self.trace, result["lines"], result["cuts"], echo=echo,
                         warmup_dropped=sum(s.warmup_dropped for s in stats), dropped=self.dropped,
                         restarts=restarts)
