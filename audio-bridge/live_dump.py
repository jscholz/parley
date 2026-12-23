"""Opt-in, ten-minute live audio trace. Times are relative to first mic PCM."""
from dataclasses import asdict
import json
import logging
import os
from pathlib import Path
import time
import wave
from contextlib import ExitStack

RATE = 24000
LIMIT = 600 * RATE


class LiveDump:
    def __init__(self, peer, *, enabled=True):
        self.files = ExitStack()
        self.start = None
        self.replies = {}
        self.stt_sessions = []
        self.active = False
        if not enabled:
            return
        if root := os.getenv("PARLEY_LIVE_DUMP_DIR"):
            try:
                path = Path(root) / peer
                path.mkdir(mode=0o700, parents=True)
                def audio(name):
                    out = self.files.enter_context(wave.open(str(path / name), "wb"))
                    out.setparams((1, 2, RATE, 0, "NONE", ""))
                    return out
                self.mic = audio("mic-as-sent.wav")
                self.stt = audio("stt-input.wav")
                self.summary = self.files.enter_context((path / "stt-input.jsonl").open("w"))
                self.ref = audio("reference.wav")
                self.lines = self.files.enter_context((path / "replies.jsonl").open("w"))
                self.reports = self.files.enter_context((path / "playout.jsonl").open("w"))
                self.active = True
            except OSError:
                logging.exception("Cannot start live dump")
                self.close()

    def record(self, kind, data, reply=None):
        if not self.active:
            return
        now = time.monotonic()
        if self.start is None:
            if kind != "mic":
                return
            self.start = now
        offset = round((now - self.start) * RATE)
        if offset >= LIMIT:
            self.close()
            return
        try:
            if kind == "mic":
                self.mic.writeframesraw(data[:2 * (LIMIT - self.mic.getnframes())])
            elif kind == "stt":
                self.stt.writeframesraw(data[:2 * (LIMIT - self.stt.getnframes())])
            elif kind == "report":
                print(json.dumps(dict(data, received_ms=offset / 24)), file=self.reports, flush=True)
            else:
                line = self.replies.setdefault(reply, dict(reply_id=reply, text=""))
                if kind == "text":
                    line["text"] = data
                    return
                pos = self.ref.getnframes()
                if pos >= LIMIT:
                    return
                if "start_ms" not in line:
                    self.pad(max(pos, offset))
                    pos = self.ref.getnframes()
                    line["start_ms"] = pos / 24
                self.ref.writeframesraw(data[:2 * (LIMIT - pos)])
        except OSError:
            self.close()

    def pad(self, to):
        while self.ref.getnframes() < to:
            self.ref.writeframesraw(bytes(2 * min(RATE, to - self.ref.getnframes())))

    def close(self):
        try:
            with self.files:
                if self.active:
                    self.active = False
                    for stats in self.stt_sessions:
                        print(json.dumps(asdict(stats)), file=self.summary)
                    self.pad(self.mic.getnframes())
                    for line in self.replies.values():
                        if "start_ms" in line:
                            print(json.dumps(line), file=self.lines)
                    self.replies.clear()
        except OSError:
            logging.exception("Cannot finish live dump")
