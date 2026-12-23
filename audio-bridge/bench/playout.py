from collections import Counter, defaultdict, deque

import numpy as np


class Playout:
    """MeetingPlayout.swift on the bench device clock (no thread contention)."""
    def __init__(self):
        self.frames = deque()
        self.queued = Counter()
        self.ended = set()
        self.current = None
        self.latest = self.clock = self.drops = self.underruns = 0
        self.running = False
        self.first = None

    def begin(self, rid):
        if rid > self.latest:
            self.current = self.latest = rid

    def finish(self, rid):
        if rid == self.current:
            self.ended.add(rid)
            self.current = None

    def cut(self, rid=None):
        if rid is None or rid == self.current:
            self.current = None
        self.frames = deque(f for f in self.frames if rid is not None and f[0] != rid)
        if rid is None:
            self.queued.clear()
        else:
            self.queued[rid] = 0
        if not self.frames:
            self.first = None
            self.running = False

    def append(self, data):
        rid = int.from_bytes(data[:4], "big")
        if rid != self.current or not 6 <= len(data) <= 964 or len(data) % 2:
            self.drops += 1
            return
        if len(self.frames) == 500:
            victim = int(self.frames[0][2] != 0)
            old, pcm, _ = self.frames[victim]
            del self.frames[victim]
            self.queued[old] -= len(pcm)
            self.drops += 1
        pcm = np.frombuffer(data, "<i2", offset=4)
        self.frames.append((rid, pcm, 0))
        self.queued[rid] += len(pcm)

    def pull(self, size):
        start = self.clock
        self.clock += size
        if not self.running:
            if not self.frames:
                return
            if self.first is None:
                self.first = start
            if self.queued.total() < 100 * 24 and self.frames[-1][0] not in self.ended:
                size -= max(0, self.first + 160 * 24 - start)
                if size <= 0:
                    return
            self.first = None
            self.running = True
        while size:
            if not self.frames:
                if self.current is not None:
                    self.underruns += 1
                self.running = False
                return
            rid, pcm, offset = self.frames.popleft()
            n = min(size, len(pcm) - offset)
            if offset+n < len(pcm):
                self.frames.appendleft((rid, pcm, offset+n))
            self.queued[rid] -= n
            size -= n
            yield rid, pcm[offset:offset+n]


class Speaker:
    """One decoded Opus packet per runner quantum, never before its deadline."""
    def __init__(self, delay_ms):
        if not np.isfinite(delay_ms) or delay_ms < 0:
            raise ValueError("Invalid BENCH_PLAYOUT_MS")
        self.delay = delay_ms / 1000
        self.frames = deque()
        self.pending = Counter()
        self.sent = {}
        self.delays = defaultdict(list)

    def mark(self, pts, rid, now):
        self.sent[pts] = rid, now
        self.pending[rid] += 1

    def receive(self, pts, pcm, now):
        rid, sent = self.sent.pop(pts, (None, None))
        self.frames.append((now + self.delay, rid, sent, pcm, pts))

    def pull(self, now):
        if self.frames and self.frames[0][0] <= now:
            _, rid, sent, pcm, self.last_pts = self.frames.popleft()
            if rid is not None:
                self.pending[rid] -= 1
                self.delays[rid].append((now - sent) * 1000)
            return rid, pcm


class BrowserProgress:
    """playback.ts watchPlayback with a continuously running audio element.

    aiortc lacks jitterBufferEmittedCount, so use the same zero-stats fallback.
    This estimate must remain independent of the simulated speaker delay.
    """
    reply = None

    def mark(self, event, now):
        self.marked = now
        self.sample, self.sent_ms = event["at_sample"], event["sent_ms"]
        if self.reply != event["reply_id"]:
            self.reply = event["reply_id"]
            self.origin = now - (self.sent_ms - 20)/1000
            self.last = 0

    def progress(self, now, drained=False, interrupted=False):
        played = max(self.last, min(self.sent_ms, round((now-self.origin)*1000)))
        queued = self.sent_ms - played
        report = retry = None
        if interrupted or played > self.last:
            report = dict(type="live-playback", reply_id=self.reply, played_ms=played,
                          queued_ms=0 if interrupted else queued,
                          at_sample=self.sample + round((now-self.marked)*24000))
            self.last = played
        if queued and not drained and not interrupted:
            retry = (queued+20)/1000
        return report, retry
