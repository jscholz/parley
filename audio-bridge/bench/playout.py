from collections import Counter, deque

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
