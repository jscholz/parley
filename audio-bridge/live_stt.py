"""A bounded branch of the 24 kHz input stream. All offsets are client samples."""
import asyncio
import os
import logging
from collections import deque
from dataclasses import replace

from sage_assist import Transcript

import live_protocol as proto

RATE = proto.SAMPLE_RATE


class Transcriber:
    def __init__(self, owner, spec, names):
        self.owner, self.names = owner, names
        self.queue = asyncio.Queue(150)
        self.offset = self.floor = 0
        self.segments = {}
        self.closed = deque(maxlen=32)
        self.sent = {}
        self.windows = {}
        self.task = None
        self.down = False
        if spec and spec.provider == "deepgram" and spec.get_api_key():
            self.spec = spec
            self.task = asyncio.create_task(self.run())
        else:
            owner.session._dc({"type": "stt-down"})
            logging.warning("Client assists need Deepgram credentials; STT unavailable")

    def reset(self):
        self.floor = self.offset
        self.segments.clear()
        while not self.queue.empty():
            self.queue.get_nowait()

    def restart(self, names):
        self.task.cancel()
        self.reset()
        self.names = names
        self.task = asyncio.create_task(self.run())

    def feed(self, pcm):
        if not self.task:
            return
        if self.queue.full():
            self.down = True
            self.owner.session._dc({"type": "stt-down"})
            self.restart(self.names)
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
        from providers import get_stt_provider
        while True:
            base = self.floor
            try:
                options = dict(self.spec.options, model="nova-3", keyterms=self.names)
                provider = get_stt_provider(replace(self.spec, options=options))
                async for tx in provider.stream(self.audio()):
                    if tx.start is None or not tx.duration or not tx.text or base != self.floor:
                        continue
                    if self.down:
                        self.down = False
                        self.owner.session._dc({"type": "stt-up"})
                    if tx.is_final:
                        self.final(tx, base)
            except Exception as exc:
                logging.warning("Live STT stream reset (%s)", type(exc).__name__)
            self.down = True
            self.owner.session._dc({"type": "stt-down"})
            await asyncio.sleep(.5)
            self.reset()

    # A final whose words fall just outside every utterance still belongs to
    # the nearest one: Sage's boundaries are whole seconds and it splits or
    # trims an utterance spoken over a reply.
    NEAR = RATE
    # One final can span the agent's own echo and then the user's words (raw
    # mic, an interruption). Words that ended this long before Sage opened
    # the utterance are not part of it. Sage opens an utterance up to a couple
    # of seconds after the first word of an interruption, hence the size.
    LEAD = round(float(os.getenv("PARLEY_STT_LEAD_S") or 1.5) * RATE)

    def final(self, tx, base=0):
        # Deepgram's result window includes silence before the first word,
        # so use the span of the words themselves.
        start, end = tx.speech_span or (tx.start, tx.start + tx.duration)
        key = base + round(start * RATE)
        words = [(text, base + round(a * RATE), base + round(b * RATE)) for text, a, b in getattr(tx, "words", None) or []]
        self.segments[key] = (base + round(end * RATE), tx.text, words)
        if len(self.segments) > 128:
            del self.segments[min(self.segments)]
        self.submit()

    def event(self, event):
        if event["type"] != proto.S_SAGE_UTTERANCE or not event.get("client_samples"):
            return
        uid = event["utterance_id"]
        boundary = event["client_samples"][0]
        if "ended_seq" not in event:
            self.windows[uid] = boundary
        elif uid in self.windows:
            if len(self.closed) == self.closed.maxlen:
                self.sent.pop(self.closed[0][0], None)
            self.closed.append((uid, self.windows.pop(uid), boundary))
            self.submit()

    def owner_of(self, start, end):
        """The utterance a final's words belong to: the one they overlap most,
        else the nearest within NEAR. An utterance still open may be the
        owner; its words wait until it closes."""
        spans = [(uid, a, b) for uid, a, b in self.closed]
        spans += [(uid, a, max(self.offset, a + 1)) for uid, a in self.windows.items()]
        best, score = None, None
        for uid, a, b in spans:
            overlap = min(end, b) - max(start, a)
            gap = max(a - end, start - b, 0)
            if overlap <= 0 and gap > self.NEAR:
                continue
            rank = (overlap > 0, overlap if overlap > 0 else -gap)
            if score is None or rank > score:
                best, score = uid, rank
        return best

    def submit(self):
        # Finals can precede or follow the closing boundary. ExternalTranscripts
        # waits for the last unit and handles revisions under the same id.
        owned = {}
        opened = {uid: a for uid, a, _ in self.closed}
        opened.update(self.windows)
        for start, (end, text, words) in sorted(self.segments.items()):
            uid = self.owner_of(start, end)
            if uid is None:
                continue
            if words:
                kept = [w for w, _, b in words if b > opened[uid] - self.LEAD]
                if not kept:
                    continue
                if len(kept) < len(words):
                    text = " ".join(kept)
            owned.setdefault(uid, []).append(text)
        for uid, _, _ in self.closed:
            parts = owned.get(uid)
            if parts and self.sent.get(uid) != parts:
                self.sent[uid] = parts
                self.owner.source.submit(Transcript(uid, " ".join(parts)))
