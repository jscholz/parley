"""A bounded branch of the 24 kHz input stream. All offsets are client samples."""
import asyncio
import logging
import re
from dataclasses import replace

import live_protocol as proto

RATE = proto.SAMPLE_RATE
STOCK = {"you", "thank you", "thanks", "thanks for watching", "thank you for watching", "bye", "bye bye"}


def accepted(text, voice_ms, measured):
    words = " ".join(re.findall(r"\w+", text.casefold()))
    return bool(words and measured and voice_ms >= (250 if words in STOCK else 150))


def addressed(text, names):
    name = "(?:" + "|".join(re.escape(n) for n in names if n) + ")"
    match = re.compile(r"(?:^(?:(?:hey|hi|ok|okay)\s+)?|,\s*)" + name + r"(?=\s*(?:,|$))", re.I)
    # Deepgram can omit the vocative comma before a direct request.
    direct = re.compile(r"^(?:(?:hey|hi|ok|okay)\s+)?" + name +
                        r"\s+(?:please|start|stop|tell|show|check|what|where|when|how|who|can you|could you|would you)\b", re.I)
    sentences = re.split(r"[.!?]+\s*", text.strip())
    for i, sentence in enumerate(sentences):
        if match.search(sentence.strip()) or direct.search(sentence.strip()):
            if re.fullmatch(r"(?:(?:hey|hi|ok|okay),?\s+)?" + name, sentence.strip(), re.I) and i+1 < len(sentences):
                return sentence + ", " + sentences[i+1]
            return sentence
    return ""


class Transcriber:
    def __init__(self, owner, spec, names):
        self.owner, self.names = owner, names
        self.queue = asyncio.Queue(150)
        self.offset = self.floor = 0
        self.segments = {}
        self.final_received = asyncio.Event()
        self.windows = {}
        self.closed = set()
        self.last_unit = 0
        self.task = None
        self.down = False
        if spec and spec.provider == "deepgram" and spec.get_api_key():
            self.spec = replace(spec, options={**spec.options, "model": "nova-3"})
            self.task = asyncio.create_task(self.run())
        else:
            owner.session._dc({"type": "stt-down"})
            logging.warning("Client assists need Deepgram credentials; STT unavailable")

    def reset(self):
        self.floor = self.offset
        self.segments.clear()
        while not self.queue.empty():
            self.queue.get_nowait()

    def feed(self, pcm):
        if not self.task:
            return
        if self.queue.full():
            self.down = True
            self.owner.session._dc({"type": "stt-down"})
            self.task.cancel()
            self.reset()
            self.task = asyncio.create_task(self.run())
        self.queue.put_nowait(pcm)
        self.offset += len(pcm)//2

    async def audio(self):
        import av
        rate = int(self.spec.options.get("sample_rate", 16000))
        converter = av.AudioResampler(format="s16", layout="mono", rate=rate)
        while True:
            pcm = await self.queue.get()
            frame = av.AudioFrame(format="s16", layout="mono", samples=len(pcm)//2)
            frame.sample_rate = RATE
            frame.planes[0].update(pcm)
            for chunk in converter.resample(frame):
                yield chunk.to_ndarray().tobytes()

    async def run(self):
        from stt_bridge import peer_stt
        while True:
            base = self.floor
            try:
                provider = peer_stt(self.owner.session.peer, self.spec, self.names, live=True)
                async for tx in provider.stream(self.audio()):
                    if tx.start is None or not tx.duration or not tx.text or base != self.floor:
                        continue
                    if self.down:
                        self.down = False
                        self.owner.session._dc({"type": "stt-up"})
                    start = base + round(tx.start*RATE)
                    if start not in self.segments or not self.segments[start].is_final:
                        self.segments[start] = tx
                        if tx.is_final:
                            self.final_received.set()
            except Exception as exc:
                logging.warning("Live STT stream reset (%s)", type(exc).__name__)
            self.down = True
            self.owner.session._dc({"type": "stt-down"})
            await asyncio.sleep(.5)
            self.reset()

    def event(self, e):
        if e["type"] == proto.S_SAGE_UNIT:
            if self.last_unit and e["n"] > self.last_unit + 1:
                self.down = True
                self.owner.session._dc({"type": "stt-down"})
                for window in self.windows.values():
                    window["gap"] = True
            self.last_unit = e["n"]
        uid = e.get("utterance_id")
        if not uid or uid in self.closed or e.get("source") == "text":
            return
        if e["type"] == proto.S_SAGE_UTTERANCE:
            window = self.windows.setdefault(uid, {"first": e["started_seq"], "units": {}})
            if "ended_seq" in e and not window.get("closing"):
                window["closing"] = e["ended_seq"]
                self.owner.spawn(self.finish(uid))
        elif e["type"] == proto.S_SAGE_UNIT and uid in self.windows:
            self.windows[uid]["units"][e["input_seq"]] = e

    async def finish(self, uid):
        # Don't discard a held meeting reply just because the provider's
        # final arrived after the usual 750 ms grace. Stay inside this turn.
        await asyncio.sleep(.75)
        window = self.windows.pop(uid)
        self.closed.add(uid)
        seqs = range(window["first"], window["closing"]+1)
        if window.get("gap") or not all(n in window["units"] for n in seqs):
            return
        units = [window["units"][n] for n in seqs if window["units"][n].get("source") == "audio"]
        if any(not u.get("client_samples") for u in units):
            return
        if not units or not all(u.get("voice_measured") for u in units):
            return
        start, end = units[0]["client_samples"][0], units[-1]["client_samples"][1]
        if start < self.floor:
            return
        if self.owner.session.config.meeting:
            loop = asyncio.get_running_loop()
            deadline = loop.time() + 2
            while not any(tx.is_final and start <= pos + round(tx.duration*RATE)//2 < end
                          for pos, tx in self.segments.items()):
                if uid != self.owner.current or self.floor > start:
                    return
                self.final_received.clear()
                try:
                    await asyncio.wait_for(self.final_received.wait(), deadline - loop.time())
                except asyncio.TimeoutError:
                    break
        parts = []
        for pos, tx in sorted(self.segments.items()):
            stop = pos + round(tx.duration*RATE)
            if stop <= start or start <= (pos+stop)//2 < end:
                del self.segments[pos]
                if stop > start and tx.is_final:
                    parts.append(tx)
        text = " ".join(t.text for t in parts).strip()
        if accepted(text, sum(u["voice_ms"] for u in units), True):
            self.owner.line(uid, text, start, all(t.confidence is not None and t.confidence >= .5 for t in parts))
