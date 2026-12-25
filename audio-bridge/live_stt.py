"""A bounded branch of the 24 kHz input stream. All offsets are client samples."""
import asyncio
import base64
import logging
import time
from collections import deque
from typing import Callable
from dataclasses import dataclass, replace

from sage_assist import Transcript
from sage_assist.observations import TranscriptMatcher

import voice_protocol as vp
import live_protocol as proto

RATE = proto.SAMPLE_RATE


@dataclass
class InputStats:
    source: str = "raw"
    gaps: int = 0
    gap_samples: int = 0
    overlaps: int = 0
    aec_false: int = 0
    fallback: bool = False
    warmup_dropped: int = 0


@dataclass(frozen=True)
class SttPort:
    emit: Callable[[vp.VoiceEvent], bool]
    record: Callable[[str, bytes], None]
    submit: Callable[[Transcript], None]


class Transcriber:
    def __init__(self, port: SttPort, spec, names, lead_s=1.5, warmup=False):
        # One final can span the agent's own echo and then the user's words (raw
        # mic, an interruption). Words that ended this long before Sage opened
        # the utterance are not part of it. Sage opens an utterance up to a couple
        # of seconds after the first word of an interruption, hence the size.
        self.lead = round(lead_s * RATE)
        self.port, self.names = port, names
        self.queue = asyncio.Queue(150)
        # One Transcriber per Sage connection. Provider restarts keep these clocks.
        self.stats = InputStats()
        self.appended = self.offset = self.floor = 0
        self.lag_since = None
        self.segments = {}
        self.closed = deque(maxlen=32)
        self.sent = {}
        self.windows = {}
        self.answers = {}
        self.task = None
        self.down = False
        # Echo warm-up (cancelled-echo calls): until the phone's canceller has
        # heard a few seconds of reply, the server silences the mic during reply
        # playback and marks those units warmup:true. What our recogniser hears
        # there is the agent's own voice. The library remembers those spans on
        # the client-sample clock, which is this one, and judges each line.
        self.warmup = TranscriptMatcher(RATE, overlap=True) if warmup else None
        # While warming, a line is judged only once the units covering it arrived.
        self.warming = warmup
        if spec and spec.provider == "deepgram" and spec.get_api_key():
            self.spec = spec
            self.task = asyncio.create_task(self.run())
        else:
            port.emit(vp.stt_down())
            logging.warning("Client assists need Deepgram credentials; STT unavailable")

    @property
    def source(self):
        return self.stats.source

    @source.setter
    def source(self, value):
        self.stats.source = value

    def reset(self):
        self.floor = self.offset
        self.segments.clear()
        # A cancelled provider's PCM pump may still be awaiting the old queue.
        self.queue = asyncio.Queue(self.queue.maxsize)

    def restart(self, names):
        self.task.cancel()
        self.reset()
        self.names = names
        self.task = asyncio.create_task(self.run())

    def feed(self, pcm):
        if not self.task:
            return
        start = self.appended
        self.appended += len(pcm) // 2
        if self.source == "cleaned":
            if self.appended - self.offset <= RATE // 2:
                self.lag_since = None
                return
            now = time.monotonic()
            if self.lag_since is None:
                self.lag_since = now
                return
            if now < self.lag_since + .2:
                return
            # Abandon the missing interval. Provider time zero is the start
            # of this append, including when this append alone is >500 ms.
            self.fall_back("cleaned audio lagging", start)
        self._enqueue(pcm)

    def fall_back(self, why, start=None):
        """Use the raw mic for the rest of this connection."""
        if self.source != "cleaned":
            return
        logging.warning("%s, using the raw mic for speech-to-text", why)
        self.source = "raw"
        self.stats.fallback = True
        self.offset = self.appended if start is None else start
        if self.task:
            self.restart(self.names)

    def cleaned(self, event):
        if not self.task or self.source != "cleaned":
            return
        a, b = event["client_samples"]
        if not 0 <= a < b <= self.appended:
            raise ValueError("invalid cleaned audio range")
        if event.get("aec") is False:
            self.stats.aec_false += 1
            if self.stats.aec_false == 1:
                logging.warning("cleaned audio aec:false, passing through mic audio")
        if a < self.offset:
            self.stats.overlaps += 1
            if self.stats.overlaps == 1:
                logging.warning("cleaned audio overlap, dropping %d samples", min(b, self.offset) - a)
            if b <= self.offset:
                return
        missing = (b if event.get("gap") else a) - self.offset
        if missing > 0:
            self.stats.gaps += 1
            self.stats.gap_samples += missing
            if self.stats.gaps == 1:
                logging.warning("cleaned audio gap, padding %d samples", missing)
            self._enqueue(bytes(2 * missing))
        if not event.get("gap"):
            pcm = base64.b64decode(event["audio"], validate=True)
            if len(pcm) != 2 * (b - a):
                raise ValueError("cleaned audio length mismatch")
            self._enqueue(pcm[2 * (self.offset - a):])
        if self.appended - self.offset <= RATE // 2:
            self.lag_since = None

    def _enqueue(self, pcm):
        if self.queue.full():
            self.down = True
            self.port.emit(vp.stt_down())
            self.restart(self.names)
        self.queue.put_nowait(pcm)
        self.offset += len(pcm)//2

    async def audio(self, queue):
        import av
        rate = int(self.spec.options.get("sample_rate", 16000))
        converter = av.AudioResampler(format="s16", layout="mono", rate=rate)
        while True:
            pcm = await queue.get()
            self.port.record("stt", pcm)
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
                async for tx in provider.stream(self.audio(self.queue)):
                    if tx.start is None or not tx.duration or not tx.text or base != self.floor:
                        continue
                    if self.down:
                        self.down = False
                        self.port.emit(vp.stt_up())
                    if tx.is_final:
                        self.final(tx, base)
            except Exception as exc:
                logging.warning("Live STT stream reset (%s)", type(exc).__name__)
            self.down = True
            self.port.emit(vp.stt_down())
            await asyncio.sleep(.5)
            self.reset()

    # A final whose words fall just outside every utterance still belongs to
    # the nearest one: Sage's boundaries are whole seconds and it splits or
    # trims an utterance spoken over a reply.
    NEAR = RATE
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

    def unit(self, event):
        """A sage.unit: remember warm-up seconds, release lines they cover."""
        if self.warmup is None or event.get("type") != proto.S_SAGE_UNIT:
            return
        self.warmup.observe(event, [])
        flag = (event.get("evidence") or {}).get("warmup")
        if flag is not None:
            self.warming = bool(flag)
        self.submit()

    def rearm(self):
        """sage.input.reset was sent: the server's warm-up starts over."""
        if self.warmup is not None:
            self.warming = True

    def warm(self, start, end):
        """True: drop (mostly warm-up audio). None: wait for its units. False: keep."""
        if self.warmup is None:
            return False
        if self.warming and end > (self.warmup.consumed or 0):
            return None
        return self.warmup.warm(dict(start=start / RATE, end=end / RATE))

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

    def answered(self, uid, sample):
        """The reply to utterance `uid` began at this mic sample. What the mic
        picks up from then on is that reply coming back, not more of the
        question: without this the start of the answer was appended to the
        user's line ("No, that's not what I asked. Got it.")."""
        # Sage's per-second units name the listener's CURRENT utterance next to
        # whatever reply is playing, so a reply that was already playing when the
        # utterance began can arrive here too. A reply cannot answer something
        # said after it started: ignore it (it once erased whole interruptions).
        started = dict(self.windows)
        started.update({u: a for u, a, _ in self.closed})
        if uid and uid not in self.answers and uid in started and sample > started[uid]:
            self.answers[uid] = sample
            if len(self.answers) > 64:
                del self.answers[next(iter(self.answers))]
            self.submit()

    def submit(self):
        # Finals can precede or follow the closing boundary. ExternalTranscripts
        # waits for the last unit and handles revisions under the same id.
        owned, held = {}, set()
        opened = {uid: a for uid, a, _ in self.closed}
        opened.update(self.windows)
        for start, (end, text, words) in sorted(self.segments.items()):
            warm = self.warm(start, end)
            if warm:
                del self.segments[start]
                self.stats.warmup_dropped += 1
                logging.info('[live] speech-to-text line dropped (warm-up): "%s"', text)
                continue
            uid = self.owner_of(start, end)
            if uid is None:
                continue
            if warm is None:
                # Its utterance waits too, so a line is never sent without it.
                held.add(uid)
                continue
            answer = self.answers.get(uid)
            if words:
                kept = [w for w, a, b in words
                        if b > opened[uid] - self.lead and (answer is None or a < answer)]
                if not kept:
                    continue
                if len(kept) < len(words):
                    text = " ".join(kept)
            elif answer is not None and start >= answer:
                continue
            owned.setdefault(uid, []).append(text)
        for uid, _, _ in self.closed:
            parts = owned.get(uid)
            if parts and uid not in held and self.sent.get(uid) != parts:
                self.sent[uid] = parts
                self.port.submit(Transcript(uid, " ".join(parts)))
