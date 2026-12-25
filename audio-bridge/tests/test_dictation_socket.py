import asyncio
from types import SimpleNamespace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import dictation_socket
import stt_bridge
import voice_protocol as vp
from providers.stt import Transcript

PATH = "/v1/rtc/dictation"


class Speech:
    def __init__(self):
        self.frames = []

    async def stream(self, source):
        async for pcm in source:
            self.frames.append(pcm)
            yield Transcript(str(pcm[0]), pcm[0] % 2 == 0)

    async def transcribe(self, data, mime):
        self.batch = data[44:]
        return "One pass."

    async def aclose(self):
        pass


def client(monkeypatch, speech):
    monkeypatch.setattr(stt_bridge, "peer_stt", lambda *_: speech)
    app = web.Application()
    dictation_socket.register(app, SimpleNamespace(stt=SimpleNamespace(provider="deepgram")))
    return TestClient(TestServer(app))


def frame(i):
    return i.to_bytes(4, "big") + bytes([i]) * 640


@pytest.mark.asyncio
@pytest.mark.parametrize("burst", [False, True])
async def test_stream(monkeypatch, burst):
    speech = Speech()
    async with client(monkeypatch, speech) as http:
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", []))
        assert await ws.receive_json() == vp.ack(0)
        for i in range(1, 13):
            await ws.send_bytes(frame(i))
            if not burst:
                await asyncio.sleep(.02)
        events = [await ws.receive_json() for _ in range(13)]
        assert vp.ack(10) in events
        events.remove(vp.ack(10))
        assert events == [vp.stream_words(str(i), i % 2 == 0) for i in range(1, 13)]
        await ws.close(code=1001)
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], 11))
        assert await ws.receive_json() == vp.ack(12)
        for i in range(11, 14):
            await ws.send_bytes(frame(i))
        assert await ws.receive_json() == vp.stream_words("13", False)
        await ws.send_json(vp.finish())
        assert await ws.receive_json() == vp.ack(13)
        assert await ws.receive_json() == vp.dictation_result("t", text="One pass.")
        assert speech.frames == [frame(i)[4:] for i in range(1, 14)]
        assert speech.batch == b"".join(speech.frames)


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", [None, b"x", frame(0), frame(2)])
async def test_protocol(monkeypatch, bad):
    async with client(monkeypatch, Speech()) as http:
        ws = await http.ws_connect(PATH)
        start = vp.dictation_start("c", "t", [])
        if bad is None:
            start["sample_rate"] = 8000
        await ws.send_json(start)
        if bad:
            assert await ws.receive_json() == vp.ack(0)
            await ws.send_bytes(bad)
        assert await ws.receive_json() == vp.error("protocol")


@pytest.mark.asyncio
async def test_five_second_burst_then_live(monkeypatch):
    speech = Speech()
    async with client(monkeypatch, speech) as http:
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", []))
        assert await ws.receive_json() == vp.ack(0)
        for i in range(1, 251):
            await ws.send_bytes(frame(i))
        messages = [await ws.receive_json() for _ in range(275)]
        assert [e for e in messages if vp.kind(e) == "transcript"] == [
            vp.stream_words(str(i), i % 2 == 0) for i in range(1, 251)]
        await ws.send_bytes(frame(251))
        assert await ws.receive_json() == vp.stream_words("251", False)
        await ws.send_json(vp.finish(False))
        assert await ws.receive_json() == vp.ack(251)
        assert (await ws.receive_json())["text"].endswith("250 251")
        assert speech.frames == [frame(i)[4:] for i in range(1, 252)]


async def connect(http, key="t", terms=None):
    ws = await http.ws_connect(PATH)
    await ws.send_json(vp.dictation_start("c", key, terms or []))
    return ws


@pytest.mark.asyncio
async def test_transport_error_keeps_take(monkeypatch):
    receive = web.WebSocketResponse.receive

    async def broken_receive(ws, *args, **kwargs):
        msg = await receive(ws, *args, **kwargs)
        if msg.data == b"disconnect":
            return SimpleNamespace(type=web.WSMsgType.ERROR, data=ConnectionResetError())
        return msg

    monkeypatch.setattr(web.WebSocketResponse, "receive", broken_receive)
    async with client(monkeypatch, Speech()) as http:
        ws = await connect(http)
        assert await ws.receive_json() == vp.ack(0)
        await ws.send_bytes(frame(1))
        assert await ws.receive_json() == vp.stream_words("1", False)
        await ws.send_bytes(b"disconnect")
        assert (await ws.receive(timeout=1)).type == web.WSMsgType.CLOSE
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], 2))
        assert await ws.receive_json() == vp.ack(1)
        await ws.send_bytes(frame(2))
        assert await ws.receive_json() == vp.stream_words("2", True)


@pytest.mark.asyncio
async def test_new_socket_wins(monkeypatch):
    async with client(monkeypatch, Speech()) as http:
        old = await connect(http)
        await old.receive_json()
        await old.send_bytes(frame(1))
        await old.receive_json()
        new = await connect(http)
        assert await new.receive_json() == vp.ack(1)
        assert (await old.receive(timeout=1)).type == web.WSMsgType.CLOSE
        await new.send_bytes(frame(2))
        assert await new.receive_json() == vp.stream_words("2", True)


@pytest.mark.asyncio
@pytest.mark.parametrize("two_pass", [False, True])
async def test_reconnecting_finish(monkeypatch, two_pass):
    class Broken(Speech):
        async def stream(self, source):
            raise RuntimeError("offline")
            yield
    async with client(monkeypatch, Broken()) as http:
        ws = await connect(http)
        await ws.receive_json()
        await ws.send_bytes(frame(1))
        await ws.send_json(vp.finish(two_pass))
        assert await ws.receive_json(timeout=1) == vp.stt_down()
        assert await ws.receive_json(timeout=1) == vp.ack(1)
        result = await ws.receive_json(timeout=1)
        assert result.get("text") == "One pass." if two_pass else result.get("error")


@pytest.mark.asyncio
async def test_serial_writes_and_terminal_final(monkeypatch):
    original = web.WebSocketResponse.send_json
    active = overlaps = 0
    sent = []

    async def delayed(self, data):
        nonlocal active, overlaps
        active += 1
        overlaps += active > 1
        await asyncio.sleep(.01)
        sent.append(data)
        await original(self, data)
        active -= 1

    monkeypatch.setattr(web.WebSocketResponse, "send_json", delayed)
    async with client(monkeypatch, Speech()) as http:
        ws = await connect(http)
        await ws.receive_json()
        for i in range(1, 11):
            await ws.send_bytes(frame(i))
        await ws.send_json(vp.finish())
        async for _ in ws:
            pass
        assert overlaps == 0
        assert sent[-1] == vp.dictation_result("t", text="One pass.")


@pytest.mark.asyncio
async def test_take_limit(monkeypatch):
    monkeypatch.setattr(dictation_socket.dictation_final, "MAX_SECONDS", 1)
    async with client(monkeypatch, Speech()) as http:
        ws = await connect(http)
        await ws.receive_json()
        for i in range(1, 52):
            await ws.send_bytes(frame(i))
        messages = [m.json() async for m in ws]
        assert messages[-1] == vp.error("take_limit")
        assert ws.close_code == 1000


@pytest.mark.asyncio
async def test_host_limits(monkeypatch):
    async with client(monkeypatch, Speech()) as http:
        for i in range(2):
            ws = await connect(http, str(i))
            assert await ws.receive_json() == vp.ack(0)
        assert await (await connect(http)).receive_json() == vp.error("busy")


@pytest.mark.asyncio
async def test_terms_and_disconnected_events(monkeypatch):
    monkeypatch.setattr(stt_bridge, "peer_stt", lambda *_: Speech())
    take = dictation_socket.Take(vp.dictation_start("c", "t", ["x"*100]*80),
                                  SimpleNamespace(stt=SimpleNamespace(provider="deepgram")))
    try:
        for i in range(300):
            take.event_sink(vp.stream_words(str(i), True))
        assert take.events.get_nowait() == vp.stream_words("0", True)
        assert len(take.extra["keyterms"]) <= 32
        assert all(len(k) <= 48 for k in take.extra["keyterms"])
    finally:
        take.stop()


@pytest.mark.asyncio
async def test_closed_before_start(monkeypatch):
    writes = []
    original = web.WebSocketResponse.send_json

    async def observe(self, data):
        writes.append(data)
        await original(self, data)

    monkeypatch.setattr(web.WebSocketResponse, "send_json", observe)
    async with client(monkeypatch, Speech()) as http:
        ws = await http.ws_connect(PATH)
        await ws.close()
    assert writes == []


@pytest.mark.asyncio
@pytest.mark.parametrize("two_pass", [False, True])
async def test_finish_timeout_cancels_provider(monkeypatch, two_pass):
    cancelled = asyncio.Event()

    class Hung(Speech):
        async def hang(self):
            try:
                await asyncio.Future()
            finally:
                cancelled.set()

        async def stream(self, source):
            async for _ in source:
                if not two_pass:
                    await self.hang()
            if False:
                yield

        async def transcribe(self, data, mime):
            await self.hang()

    monkeypatch.setattr(dictation_socket, "FINISH_SECONDS", .05, raising=False)
    async with client(monkeypatch, Hung()) as http:
        ws = await connect(http)
        await ws.receive_json()
        await ws.send_bytes(frame(1))
        await ws.send_json(vp.finish(two_pass))
        assert await ws.receive_json(timeout=1) == vp.ack(1)
        assert await ws.receive_json(timeout=1) == vp.dictation_result("t", error="finish timeout")
        await asyncio.wait_for(cancelled.wait(), 1)


@pytest.mark.asyncio
async def test_full_queue_finish(monkeypatch):
    monkeypatch.setattr(stt_bridge, "peer_stt", lambda *_: Speech())
    take = dictation_socket.Take(vp.dictation_start("c", "t", []),
                                  SimpleNamespace(stt=SimpleNamespace(provider="deepgram")))
    try:
        while not take.audio.full():
            take.audio.put_nowait(b"x")
        result = await asyncio.wait_for(take.finish(False), 1)
        assert result["error"] == "incomplete stream"
    finally:
        take.stop()


@pytest.mark.asyncio
async def test_failure_after_sentinel(monkeypatch):
    class LateFailure(Speech):
        async def stream(self, source):
            async for pcm in source:
                yield Transcript("draft", False)
            raise RuntimeError("lost final")

    async with client(monkeypatch, LateFailure()) as http:
        ws = await connect(http)
        await ws.receive_json()
        await ws.send_json(vp.finish(False))
        assert await ws.receive_json(timeout=1) == vp.ack(0)
        assert (await ws.receive_json(timeout=1))["error"] == "incomplete stream"


@pytest.mark.asyncio
@pytest.mark.parametrize("minutes", [12, 20])
async def test_long_take(monkeypatch, minutes):
    class Quiet(Speech):
        async def stream(self, source):
            async for data in source:
                if not data:
                    yield Transcript("", True)

        async def transcribe(self, data, mime):
            return str((len(data) - 44) // 640)

    async with client(monkeypatch, Quiet()) as http:
        ws = await connect(http)
        assert await ws.receive_json() == vp.ack(0)
        # Accelerate the clock using 20 ms frames. The phone keeps its file
        # locally after the bridge closes, so no further frames go on the wire.
        for i in range(1, minutes * 60 * 50 + 1):
            await ws.send_bytes(i.to_bytes(4, "big") + bytes(640))
            if i % 10 == 0:
                event = await ws.receive_json(timeout=2)
                if i == 45000:
                    assert minutes == 20 and event == vp.error("take_limit")
                    assert (await ws.receive(timeout=1)).type == web.WSMsgType.CLOSE
                    assert ws.close_code == 1000
                    return
                assert event == vp.ack(i)
        assert minutes == 12
        await ws.send_json(vp.finish())
        assert await ws.receive_json() == vp.ack(36000)
        assert await ws.receive_json() == vp.dictation_result("t", text="36000")


# ── 2026-12-25: live words must survive a reconnect to the SAME bridge ─────

@pytest.mark.asyncio
async def test_provider_recovered_still_backpressures(monkeypatch):
    """A transient provider drop (stt-down, then stt-up) must not leave the
    take refusing to wait for queue room: a burst (a client draining a
    backlog) would then cancel the live stream for the rest of the take."""
    monkeypatch.setattr(stt_bridge, "STT_RETRY_BASE_S", 0.01)

    class Flaky(Speech):
        def __init__(self):
            super().__init__()
            self.opened = 0

        async def stream(self, source):
            self.opened += 1
            if self.opened == 1:
                raise RuntimeError("transient")
            async for pcm in source:
                await asyncio.sleep(.002)   # slower than the burst
                self.frames.append(pcm)
                yield Transcript(str(pcm[0]), True)

    speech = Flaky()
    async with client(monkeypatch, speech) as http:
        ws = await connect(http)
        assert await ws.receive_json() == vp.ack(0)
        assert await ws.receive_json(timeout=1) == vp.stt_down()
        def fr(i):
            return i.to_bytes(4, "big") + bytes([i % 256]) * 640
        await ws.send_bytes(fr(1))
        events = []
        while vp.stt_up() not in events:
            events.append(await ws.receive_json(timeout=2))
        for i in range(2, 702):
            await ws.send_bytes(fr(i))
        words = []
        while len(words) < 699:
            e = await ws.receive_json(timeout=5)
            if vp.kind(e) == "transcript":
                words.append(e)
        for _ in range(100):
            if len(speech.frames) == 701:
                break
            await asyncio.sleep(.01)
        assert len(speech.frames) == 701, "the burst was queued, not dropped"


@pytest.mark.asyncio
async def test_live_send_failure_closes_socket_keeps_take(monkeypatch):
    """If live words cannot be sent on a socket, the bridge closes it (the take
    is kept) instead of acking frames forever with no words."""
    original = web.WebSocketResponse.send_json
    failed = []

    async def flaky(self, data, *a, **k):
        if vp.kind(data) == "transcript" and not failed:
            failed.append(data)
            raise asyncio.TimeoutError
        return await original(self, data, *a, **k)

    monkeypatch.setattr(web.WebSocketResponse, "send_json", flaky)
    async with client(monkeypatch, Speech()) as http:
        ws = await connect(http)
        assert await ws.receive_json() == vp.ack(0)
        await ws.send_bytes(frame(1))
        assert (await ws.receive(timeout=2)).type in (web.WSMsgType.CLOSE, web.WSMsgType.CLOSED)
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], 2))
        assert await ws.receive_json(timeout=1) == vp.ack(1)
        # The word that could not be sent arrives on the new socket.
        assert await ws.receive_json(timeout=1) == vp.stream_words("1", False)
        await ws.send_bytes(frame(2))
        assert await ws.receive_json(timeout=1) == vp.stream_words("2", True)


@pytest.mark.asyncio
async def test_provider_clean_close_reconnects(monkeypatch):
    """A provider that ends its stream cleanly mid-take (no sentinel from the
    socket) is reopened: live words go on."""
    monkeypatch.setattr(stt_bridge, "STT_RETRY_BASE_S", 0.01)

    class Closes(Speech):
        async def stream(self, source):
            async for pcm in source:
                self.frames.append(pcm)
                yield Transcript(str(pcm[0]), True)
                if pcm[0] == 2:
                    return            # the provider closed normally

    speech = Closes()
    async with client(monkeypatch, speech) as http:
        ws = await connect(http)
        assert await ws.receive_json() == vp.ack(0)
        for i in (1, 2, 3):
            await ws.send_bytes(frame(i))
        got = [await ws.receive_json(timeout=2) for _ in range(3)]
        assert got[-1] == vp.stream_words("3", True)


# ── 2026-12-25: word times on the TAKE's clock (the web places each word
# where the caret was when it was spoken) ───────────────────────────────

class Timed(Speech):
    """Word i (the frame's first byte) at its time on THIS stream's clock: the
    n-th frame this stream heard starts at (n - 1) × 20 ms. `drop_after`
    closes each of the first streams after that many frames (a provider
    reconnect on the bridge)."""

    def __init__(self, drop_after=None, drops=0):
        super().__init__()
        self.drop_after, self.drops = drop_after, drops

    async def stream(self, source):
        heard = 0
        async for pcm in source:
            t = heard * .02
            heard += 1
            self.frames.append(pcm)
            yield Transcript(str(pcm[0]), True, words=[(str(pcm[0]), t + .001, t + .019)])
            if self.drops and heard == self.drop_after:
                self.drops -= 1
                raise RuntimeError("provider closed")

    async def transcribe_timed(self, data, mime):
        n = (len(data) - 44) // 640
        return "One pass.", [("One", 0.0, .5), ("pass.", (n - 1) * .02, n * .02)]


def take_time(i):
    """Frame i of the take starts at (i - 1) × 20 ms."""
    return [[str(i), round((i - 1) * .02 + .001, 3), round((i - 1) * .02 + .019, 3)]]


async def transcripts(ws, n):
    out = []
    while len(out) < n:
        event = await ws.receive_json(timeout=2)
        if vp.kind(event) == "transcript":
            out.append(event)
    return out


@pytest.mark.asyncio
async def test_word_times_on_the_take_clock_across_resume_and_provider_reconnect(monkeypatch):
    monkeypatch.setattr(stt_bridge, "STT_RETRY_BASE_S", 0.01)
    speech = Timed(drop_after=4, drops=1)
    async with client(monkeypatch, speech) as http:
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], words=True))
        assert await ws.receive_json() == vp.ack(0)
        for i in range(1, 7):
            await ws.send_bytes(frame(i))
            await asyncio.sleep(.03)
        got = await transcripts(ws, 6)
        # Frames 5 and 6 went to a NEW provider stream (its clock restarted
        # at 0); their times still count from the take's first frame.
        assert [e["words"] for e in got] == [take_time(i) for i in range(1, 7)]
        # The socket drops and resumes on the same bridge: same stream, same clock.
        await ws.close(code=1001)
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], 7, words=True))
        assert await ws.receive_json() == vp.ack(6)
        for i in range(7, 9):
            await ws.send_bytes(frame(i))
        assert [e["words"] for e in await transcripts(ws, 2)] == [take_time(7), take_time(8)]
        await ws.send_json(vp.finish())
        assert await ws.receive_json(timeout=2) == vp.ack(8)
        final = await ws.receive_json(timeout=2)
        # The complete-take final: its own clock is the take's (the audio starts at frame 1).
        assert final == vp.dictation_result("t", text="One pass.", words=[["One", 0.0, .5], ["pass.", .14, .16]])


@pytest.mark.asyncio
async def test_a_fresh_bridge_replays_the_take_from_time_zero(monkeypatch):
    speech = Timed()
    async with client(monkeypatch, speech) as http:
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], words=True))
        assert await ws.receive_json() == vp.ack(0)
        for i in range(1, 4):
            await ws.send_bytes(frame(i))
        assert [e["words"] for e in await transcripts(ws, 3)] == [take_time(i) for i in range(1, 4)]
        await ws.close(code=1000)               # the bridge forgets the take
    async with client(monkeypatch, Timed()) as http:
        # The client offers the whole take (resume 1); a fresh bridge answers 0
        # and the take is replayed: the words come again at the same times.
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], 1, words=True))
        assert await ws.receive_json() == vp.ack(0)
        for i in range(1, 4):
            await ws.send_bytes(frame(i))
        assert [e["words"] for e in await transcripts(ws, 3)] == [take_time(i) for i in range(1, 4)]
        await ws.send_json(vp.finish(False))
        assert await ws.receive_json(timeout=2) == vp.ack(3)
        # Two-pass off: the take's own finals, with their words.
        assert await ws.receive_json(timeout=2) == vp.dictation_result(
            "t", text="1 2 3", words=take_time(1) + take_time(2) + take_time(3))


@pytest.mark.asyncio
async def test_a_take_that_did_not_ask_gets_no_words(monkeypatch):
    """The phone's takes (and every call) stay as they were on the wire."""
    async with client(monkeypatch, Timed()) as http:
        ws = await connect(http)
        assert await ws.receive_json() == vp.ack(0)
        await ws.send_bytes(frame(1))
        assert await ws.receive_json() == vp.stream_words("1", True)
        await ws.send_json(vp.finish())
        assert await ws.receive_json() == vp.ack(1)
        assert await ws.receive_json() == vp.dictation_result("t", text="One pass.")


@pytest.mark.asyncio
async def test_untimed_provider_sends_no_words_field(monkeypatch):
    async with client(monkeypatch, Speech()) as http:
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], words=True))
        assert await ws.receive_json() == vp.ack(0)
        await ws.send_bytes(frame(1))
        assert await ws.receive_json() == vp.stream_words("1", False)


@pytest.mark.asyncio
@pytest.mark.parametrize("words", [False, True])
async def test_words_count_against_the_event_budget(monkeypatch, words):
    """Retained finals count with their words: a budget that five plain finals
    fit is overflowed by the same finals with words — the take ends with
    take_limit (the client then uses its complete recording), never silently."""
    class Wordy(Speech):
        async def stream(self, source):
            async for pcm in source:
                yield Transcript("word " * 10, True, words=[("word", .1 * k, .1 * k + .05) for k in range(10)])

    plain = len(__import__("json").dumps(vp.encode(vp.stream_words("word " * 10, True), "socket")))
    monkeypatch.setattr(dictation_socket, "MAX_EVENT_BYTES", plain * 6)
    async with client(monkeypatch, Wordy()) as http:
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], words=words))
        assert await ws.receive_json() == vp.ack(0)
        for i in range(1, 6):
            await ws.send_bytes(frame(i))
            await asyncio.sleep(.02)
        messages = []
        while True:
            m = await ws.receive(timeout=2)
            if m.type != web.WSMsgType.TEXT:
                break
            messages.append(m.json())
            if vp.kind(messages[-1]) == "error" or len(messages) >= 5:
                break
        assert (vp.error("take_limit") in messages) is words


def test_take_words_filters_one_word_at_a_time():
    assert vp.take_words([("a", 0, .1), ("", .1, .2), ("b", .3, .2), ("c", float("nan"), 1), ("d", .4, .5)], 1) == [
        ["a", 1.0, 1.1], ["d", 1.4, 1.5]]
    assert vp.take_words(None, 0) == []


class Mixed(Speech):
    """Odd frames get word times, even ones none (a provider that sometimes omits them)."""

    async def stream(self, source):
        async for pcm in source:
            i = pcm[0]
            yield Transcript(str(i), True, words=[(str(i), (i - 1) * .02, i * .02)] if i % 2 else None)


@pytest.mark.asyncio
async def test_a_joined_final_with_untimed_phrases_carries_no_words(monkeypatch):
    """Two-pass off: the joined live finals keep every phrase's text; when some
    came without times, the words would not cover the text, so none are sent
    (the client then keeps the live words rather than dropping a phrase)."""
    async with client(monkeypatch, Mixed()) as http:
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], words=True))
        assert await ws.receive_json() == vp.ack(0)
        for i in range(1, 3):
            await ws.send_bytes(frame(i))
        await transcripts(ws, 2)
        await ws.send_json(vp.finish(False))
        assert await ws.receive_json(timeout=2) == vp.ack(2)
        assert await ws.receive_json(timeout=2) == vp.dictation_result("t", text="1 2")


@pytest.mark.asyncio
async def test_no_live_words_with_times_means_no_words_field(monkeypatch):
    async with client(monkeypatch, Speech()) as http:
        ws = await http.ws_connect(PATH)
        await ws.send_json(vp.dictation_start("c", "t", [], words=True))
        assert await ws.receive_json() == vp.ack(0)
        for i in range(1, 3):             # untimed interim "1", final "2"
            await ws.send_bytes(frame(i))
        await transcripts(ws, 2)
        await ws.send_json(vp.finish(False))
        assert await ws.receive_json(timeout=2) == vp.ack(2)
        assert "words" not in await ws.receive_json(timeout=2)
