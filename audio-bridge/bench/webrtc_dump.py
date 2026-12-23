"""In-memory probes for one private WebRTC bench call."""
import json
import time
from pathlib import Path
from unittest.mock import patch

import numpy as np
from scipy.io import wavfile

import live_voice
from live_dump import LiveDump


class WebRTCDump:
    def __init__(self, root):
        self.root = Path(root)
        self.mic = {}
        self.reply = {}
        self.before = []
        self.played = []
        self.pending = None
        self.origin = None

    def capture(self, frame, source):
        self.mic[frame.pts] = dict(kind="mic", pts=frame.pts, capture=time.monotonic(),
                                   source=source, append=None, input_samples=None)
        self.before.append(frame.to_ndarray().ravel().copy())

    def instrument(self, stack):
        convert = live_voice.mic_frame_to_pcm
        record = LiveDump.record
        converted = {}

        def decode(resampler, frame):
            pcm = convert(resampler, frame)
            row = self.mic[frame.pts]
            row.update(decoded=time.monotonic(), rate=frame.sample_rate,
                       channels=len(frame.layout.channels), samples=frame.samples)
            if pcm:
                converted[id(pcm)] = row
            return pcm

        def observe(dump, kind, data, reply=None):
            if kind == "mic":
                converted.pop(id(data)).update(append=time.monotonic(),
                                               input_samples=dump.mic.getnframes()+len(data)//2)
            record(dump, kind, data, reply)
            if kind == "audio":
                self.pending.update(reference=dump.ref.getnframes()-len(data)//2)

        stack.enter_context(patch.object(live_voice, "mic_frame_to_pcm", decode))
        stack.enter_context(patch.object(LiveDump, "record", observe))

    def sent(self, pts, item, now, count):
        self.pending = self.reply[pts] = dict(kind="reply", pts=pts, reply_id=item,
                                             send=now, sent_at_sample=count,
                                             delivery=None, play=None)

    def delivered(self, pts, now, pcm):
        if pts in self.reply:
            self.reply[pts].update(delivery=now, pcm=pcm)

    def render(self, played, row):
        now = time.monotonic()
        if self.origin is None:
            self.origin = now
        pcm = (played * 32768).astype("<i2")
        if row is not None:
            if np.array_equal(row.pop("pcm"), pcm):
                row.update(play=now, speaker=len(self.played)*480)
        self.played.append(pcm)

    def save(self, peer, start):
        path = self.root / peer
        (path / "README.md").write_text(Path(__file__).with_suffix(".md").read_text())
        wavfile.write(path / "speaker.wav", 24000, np.concatenate(self.played))
        wavfile.write(path / "mic-before-opus.wav", 48000, np.concatenate(self.before))
        with (path / "timeline.jsonl").open("w") as out:
            print(json.dumps(dict(kind="origins", speaker=self.origin, live_dump=start)), file=out)
            for row in [*self.mic.values(), *self.reply.values()]:
                row.pop("pcm", None)
                print(json.dumps(row), file=out)
