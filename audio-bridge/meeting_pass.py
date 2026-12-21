"""Best-effort batch corrections for the shared meeting transcript."""
import asyncio
import logging

from dictation_final import wav
from meeting_lines import settled_lines

logger = logging.getLogger(__name__)


class MeetingPass:
    def __init__(self, peer, rate, batch, send, sink=None):
        self.peer = peer
        self.rate = rate
        self.batch = batch
        self.send = send
        self.sink = sink
        self.audio = bytearray()
        self.first = self.count = 0
        self.cut = self.next_cut = None
        self.overflow = False

    def final(self, text="", speaker=None):
        if self.sink:
            self.sink.final(self.count, text, speaker)
        self.count += 1
        if self.overflow:
            # Lost a boundary during prolonged silence or a long monologue.
            # Keep the streamed words and start clean at this final.
            self.audio.clear()
            self.overflow = False
            self.first = self.count
            if self.sink:
                self.sink.streamed.clear()
                self.sink.boundary = None
        elif self.cut is None or self.cut[0] < self.rate * 2 * 10:
            # Finals carry no audio timestamps. Approximate the utterance end
            # by arrival, grouping short phrases until we have ~10s of audio.
            self.cut = len(self.audio), self.count
        else:
            self.next_cut = len(self.audio)

    def append(self, pcm):
        if self.overflow or self.peer.closed:
            return
        if self.sink:
            self.sink.begin()
        self.audio.extend(pcm)
        second = self.rate * 2
        if len(self.audio) > 60 * second:
            self.audio.clear()
            self.cut = self.next_cut = None
            self.overflow = True
            return
        if not self.cut or len(self.audio) - self.cut[0] < 10 * second:
            return
        task = self.peer.meeting_task
        if task and not task.done():
            return
        end, stop = self.cut
        self.cut = (self.next_cut - end, self.count) if self.next_cut else None
        self.next_cut = None
        first, self.first = self.first, stop
        chunk = bytes(self.audio[:end])
        del self.audio[:end]
        if chunk:
            self.peer.meeting_task = asyncio.create_task(self.refine(chunk, first, stop))

    async def refine(self, chunk, first, stop):
        try:
            if self.sink:
                streamed = [self.sink.streamed.pop(i) for i in range(first, stop)]
            text = await asyncio.wait_for(
                self.batch(wav(chunk, self.rate), "audio/wav"), timeout=20)
            if not text or self.peer.closed:
                return
            if self.sink:
                rows = settled_lines(text, streamed)
                if rows:
                    self.sink.enqueue(first, stop, rows, True)
            elif text.strip():
                self.send(self.peer, {"type": "meeting-correction", "first": first,
                                      "stop": stop, "text": text.strip()})
        except Exception as exc:
            logger.warning("Meeting batch transcription failed: %s", exc)
