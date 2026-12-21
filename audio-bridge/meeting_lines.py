"""Nonblocking capture client for meeting finals and settled PCM windows."""
import asyncio
import logging
import time
from collections import Counter, deque

import aiohttp

logger = logging.getLogger(__name__)


def settled_lines(result, streamed):
    start, end = streamed[0]["window_start"], streamed[-1]["end_ms"]
    if isinstance(result, str):
        return [{"text": result.strip(), "t_ms": streamed[0]["t_ms"], "end_ms": end}] if result.strip() else []
    turns = [u for u in result if u["text"].strip()]
    times = [min(end - 1, start + max(0, round(u["start"] * 1000))) for u in turns]
    rows = []
    scores = Counter()
    for u, t, until in zip(turns, times, times[1:] + [end]):
        rows.append(dict(text=u["text"].strip(), t_ms=t, end_ms=max(t + 1, until)))
        for line in streamed:
            overlap = min(until, line["end_ms"]) - max(t, line["t_ms"])
            if overlap > 0 and "speaker" in line:
                scores[u["speaker"], line["speaker"]] += overlap
    # Match strongest evidence first, without merging distinct local voices.
    mapping = {}
    for (local, running), _ in scores.most_common():
        if local not in mapping and running not in mapping.values():
            mapping[local] = running
    for u, row in zip(turns, rows):
        if u["speaker"] not in mapping:
            n = 1
            while n in mapping.values():
                n += 1
            mapping[u["speaker"]] = n
        row["speaker"] = mapping[u["speaker"]]
    return rows


class MeetingLines:
    def __init__(self, proxy, capture, peer, offset, offered):
        self.url = f"{proxy.rstrip('/')}/api/parley/captures/{capture}"
        self.peer = peer
        self.origin = offered - offset / 1000
        self.boundary = None
        self.streamed = {}
        self.pending = deque(maxlen=64)
        self.worker = None

    def now(self):
        return max(0, round((time.monotonic() - self.origin) * 1000))

    def begin(self):
        if self.boundary is None:
            self.boundary = self.now()

    def final(self, index, text, speaker):
        self.begin()
        end = max(self.boundary + 1, self.now())
        # A final after a long silence or provider outage must not claim
        # the entire gap. Keep the PCM origin separately for batch offsets.
        line = dict(t_ms=max(self.boundary, end - 10000), end_ms=end, text=text)
        if speaker is not None and str(speaker).isdecimal():
            line["speaker"] = int(speaker) + 1
        self.streamed[index] = dict(line, window_start=self.boundary)
        self.boundary = end
        self.enqueue(index, index + 1, [line], False)

    def enqueue(self, first, stop, lines, replace):
        self.pending.append(dict(peer=self.peer, first=first, stop=stop, lines=lines, replace=replace))
        if not self.worker or self.worker.done():
            self.worker = asyncio.create_task(self.drain())

    async def drain(self):
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=3),
                                         headers={"x-parley-client": "live-bridge"}) as http:
            while self.pending:
                body = self.pending.popleft()
                # The recorder registers and activates asynchronously. A
                # quick first final can race either step. Retrying is safe
                # even if a timed-out write reached the proxy.
                for delay in (0, 0.25, 1):
                    if delay:
                        await asyncio.sleep(delay)
                    try:
                        async with http.post(self.url + "/lines", json=body) as response:
                            response.raise_for_status()
                            break
                    except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
                        if delay == 1:
                            logger.warning("Meeting line upload failed: %s", exc)
            # No await between empty check and detaching the worker.
            self.worker = None

    async def context(self, chat):
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=1)) as http:
                async with http.get(self.url + "/transcript") as response:
                    response.raise_for_status()
                    doc = await response.json()
                    return doc["content"] if doc.get("chat_id") == chat else ""
        except Exception:
            return ""
