"""After a barge-in, the rest of the interrupted reply stays unspoken.

`{type:'barge'}` halts the TTS track and the halted round discards the
text already queued. But the agent normally keeps streaming the reply
it was interrupted in, and before this fix each later `reply_delta` for
the same message_id simply started a new TTS round — the agent resumed
talking a moment after being cut off.

The rule (audio-bridge/reply_mute.py):

  * a barge silences every reply in progress and every reply that starts
    before the user's next dispatch;
  * a silenced reply stays silent to its end, even past that dispatch;
  * replies that start after the next dispatch are spoken normally.

Three layers are pinned here: the rule on its own, the stream reader
that applies it to the TTS text queue, and the whole path — data-channel
message → reader → TTS round → frames on the outbound track.

Fakes only: no aiortc, no sockets.
"""

import asyncio
import json
import os
import sys
import types

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import dispatch_listener
import reply_mute
import stt_bridge
import tts_bridge
from stt_bridge import _ParleyStreamReader


# ── 1. The rule ───────────────────────────────────────────────────────

def test_nothing_is_muted_without_a_barge():
    m = reply_mute.ReplyMute()
    assert m.allows("a")
    assert m.allows("a")
    m.finish("a")
    assert m.allows("b")


def test_barge_silences_the_reply_in_progress():
    m = reply_mute.ReplyMute()
    assert m.allows("a")
    m.on_barge()
    assert not m.allows("a")


def test_barge_silences_later_replies_of_the_same_turn():
    m = reply_mute.ReplyMute()
    assert m.allows("a")
    m.on_barge()
    m.finish("a")
    assert not m.allows("b"), "a post-tool-call bubble of the barged turn was spoken"


def test_next_dispatch_lets_new_replies_through():
    m = reply_mute.ReplyMute()
    assert m.allows("a")
    m.on_barge()
    m.on_dispatch()
    assert m.allows("next-turn")


def test_a_silenced_reply_stays_silent_past_the_next_dispatch():
    """Never pick a reply up from the middle."""
    m = reply_mute.ReplyMute()
    assert m.allows("a")
    m.on_barge()
    assert not m.allows("b")          # started while muted
    m.on_dispatch()
    assert not m.allows("a")
    assert not m.allows("b")
    m.finish("a")
    m.finish("b")
    assert m.allows("c")


def test_barge_with_nothing_in_progress_mutes_until_dispatch():
    m = reply_mute.ReplyMute()
    m.on_barge()
    assert not m.allows("a")
    m.on_dispatch()
    assert m.allows("b")


def test_one_mute_per_peer():
    peer = types.SimpleNamespace(extra={})
    assert reply_mute.for_peer(peer) is reply_mute.for_peer(peer)


# ── 2. The stream reader ──────────────────────────────────────────────

class _FakeChannel:
    readyState = "open"

    def __init__(self):
        self.sent = []

    def send(self, raw):
        self.sent.append(json.loads(raw))


class _FakeTrack:
    """Outbound-track double: records fed frames, halt() like PCMTrack."""

    def __init__(self):
        self.halt_event = asyncio.Event()
        self.frames = []

    async def feed_async(self, pcm):
        self.frames.append(pcm)

    def halt(self):
        self.halt_event.set()


class _FakePeer:
    def __init__(self):
        self.peer_id = "mute-test-00000001"
        self.mode = "talk"
        self.closed = False
        self.on_transcript = None
        self.data_channel = _FakeChannel()
        self.extra = {}

    def touch(self):
        pass


def _delta(msgid, text):
    return ("reply_delta", {"type": "reply_delta", "chat_id": "c1",
                            "message_id": msgid, "text": text})


def _final(msgid):
    return ("reply_final", {"type": "reply_final", "chat_id": "c1",
                            "message_id": msgid})


async def _feed(reader, *envelopes):
    for event, payload in envelopes:
        await reader.process_line(f"event: {event}\n".encode())
        await reader.process_line(f"data: {json.dumps(payload)}\n".encode())
        await reader.process_line(b"\n")


def _take(q):
    items = []
    while not q.empty():
        items.append(q.get_nowait())
    return items


def _barge(peer):
    dispatch_listener._handle_inbound(peer, json.dumps({"type": "barge"}))


def _dispatch(peer, text="next question"):
    dispatch_listener._handle_inbound(
        peer, json.dumps({"type": "dispatch", "text": text}))


@pytest.fixture
def no_agent(monkeypatch):
    """`dispatch` must not try to reach a proxy from these tests."""
    async def _noop(*_a, **_kw):
        return None
    monkeypatch.setattr(stt_bridge, "dispatch_to_agent", _noop)


def _reader_setup():
    peer = _FakePeer()
    peer.extra["tts_track"] = _FakeTrack()
    q = asyncio.Queue()
    return peer, q, _ParleyStreamReader(peer, q)


@pytest.mark.asyncio
async def test_deltas_after_a_barge_do_not_reach_tts(no_agent):
    """THE regression: barge mid-stream, the agent keeps streaming."""
    peer, q, reader = _reader_setup()
    await _feed(reader, _delta("m1", "One. "))
    assert _take(q) == ["One. "]

    _barge(peer)
    await _feed(reader,
                _delta("m1", "One. Two. "),
                _delta("m1", "One. Two. Three."))

    assert _take(q) == [], (
        "text of the barged reply reached the TTS queue after the barge — "
        "the agent starts talking again right after being interrupted"
    )


@pytest.mark.asyncio
async def test_a_new_reply_in_the_barged_turn_is_silent(no_agent):
    peer, q, reader = _reader_setup()
    await _feed(reader, _delta("m1", "Let me check. "))
    assert _take(q) == ["Let me check. "]
    _barge(peer)
    await _feed(reader, _final("m1"), _delta("m2", "The answer is 42."), _final("m2"))
    assert [x for x in _take(q) if x is not None] == []


@pytest.mark.asyncio
async def test_the_next_turns_reply_is_spoken(no_agent):
    peer, q, reader = _reader_setup()
    await _feed(reader, _delta("m1", "Long answer "))
    _barge(peer)
    await _feed(reader, _delta("m1", "Long answer continues."), _final("m1"))
    _take(q)

    _dispatch(peer)
    await _feed(reader, _delta("m3", "Sure. "), _delta("m3", "Sure. Here it is."), _final("m3"))

    assert _take(q) == ["Sure. ", "Here it is.", None]


@pytest.mark.asyncio
async def test_the_barged_reply_stays_silent_even_after_the_next_dispatch(no_agent):
    """The old reply is still streaming when the user's next turn goes
    out: its tail must not be spoken, the new reply must."""
    peer, q, reader = _reader_setup()
    await _feed(reader, _delta("m1", "Old "))
    _barge(peer)
    _take(q)
    _dispatch(peer)
    await _feed(reader,
                _delta("m1", "Old reply tail."),
                _delta("m3", "New reply."))
    assert _take(q) == ["New reply."]


@pytest.mark.asyncio
async def test_no_spoken_reply_announcement_for_muted_text(no_agent):
    """The assistant transcript envelope tells the client a spoken reply
    is under way. A muted delta has no audio behind it."""
    peer, q, reader = _reader_setup()
    await _feed(reader, _delta("m1", "One. "))
    _take(q)
    _barge(peer)
    before = len(peer.data_channel.sent)
    await _feed(reader, _delta("m1", "One. Two."))
    assert peer.data_channel.sent[before:] == []

    # The end-of-reply envelope and the end-of-reply marker still go
    # out: the client drops its cursor, a waiting TTS round ends.
    await _feed(reader, _final("m1"))
    assert peer.data_channel.sent[before:] == [
        {"type": "transcript", "text": "", "is_final": True, "role": "assistant"},
    ]
    assert _take(q) == [None]


@pytest.mark.asyncio
async def test_muted_text_is_not_replayed_later(no_agent):
    """The cumulative-text trackers keep advancing while muted, so a
    later (hypothetical) unmuted delta could not replay the gap."""
    peer, q, reader = _reader_setup()
    await _feed(reader, _delta("m1", "A. "))
    _barge(peer)
    await _feed(reader, _delta("m1", "A. B. "))
    assert reader._prev_cumulative["m1"] == "A. B. "
    assert reader._prev_stripped_for_tts["m1"] == "A. B. "


def test_barge_in_stream_mode_is_harmless():
    """No TTS track (stream mode): nothing to halt, nothing to mute."""
    peer = _FakePeer()
    _barge(peer)
    assert reply_mute.for_peer(peer).muted is False


# ── 3. Whole path: frames on the outbound track ───────────────────────

def _frame(tag):
    return bytes([tag]) * tts_bridge.TTS_FRAME_BYTES


class _SpeakEachChunk:
    """TTS double: one frame per text chunk, tagged with the chunk's
    first byte so a test can read back WHAT was spoken."""

    async def synth(self, text_iter):
        async for text in text_iter:
            yield _frame(ord(text[0]))

    async def aclose(self):
        pass


async def _settle(rounds=20):
    for _ in range(rounds):
        await asyncio.sleep(0)


async def _start_tts(monkeypatch, peer, provider):
    monkeypatch.setattr(tts_bridge, "get_tts_provider", lambda _spec: provider)
    track = peer.extra["tts_track"]
    q = asyncio.Queue()
    peer.extra["tts_text_queue"] = q
    cfg = types.SimpleNamespace(tts=types.SimpleNamespace(options={}))
    task = asyncio.create_task(tts_bridge._run_tts(peer, cfg, q, track))
    return task, q, track


async def _stop(task):
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass


def _spoken(track):
    return "".join(chr(f[0]) for f in track.frames)


@pytest.mark.asyncio
async def test_end_to_end_barge_then_next_turn(monkeypatch, no_agent):
    peer = _FakePeer()
    peer.extra["tts_track"] = _FakeTrack()
    task, q, track = await _start_tts(monkeypatch, peer, _SpeakEachChunk())
    reader = _ParleyStreamReader(peer, q)
    try:
        await _feed(reader, _delta("m1", "A"))
        await _settle()
        assert _spoken(track) == "A"

        _barge(peer)
        # The agent keeps streaming the interrupted reply, then posts a
        # second bubble in the same turn.
        await _feed(reader, _delta("m1", "AB"))
        await _settle()
        await _feed(reader, _delta("m1", "ABC"))
        await _settle()
        await _feed(reader, _final("m1"), _delta("m2", "D"), _final("m2"))
        await _settle()
        assert _spoken(track) == "A", (
            f"spoken after the barge: {_spoken(track)[1:]!r} — the reply "
            "resumed after the user interrupted it"
        )

        _dispatch(peer)
        await _feed(reader, _delta("m3", "E"), _final("m3"))
        await _settle()
        assert _spoken(track) == "AE", "the next turn's reply was not spoken"
    finally:
        await _stop(task)


class _SpeakAtEnd:
    """TTS double that reads ALL the text first and only then produces
    audio, pausing at *gate* in between — a provider that buffers."""

    def __init__(self, gate):
        self.gate = gate

    async def synth(self, text_iter):
        texts = [t async for t in text_iter]
        await self.gate.wait()
        for text in texts:
            yield _frame(ord(text[0]))

    async def aclose(self):
        pass


@pytest.mark.asyncio
async def test_halted_round_does_not_eat_the_next_reply(monkeypatch):
    """A halted round drains the text queue up to its end-of-reply
    marker. If the provider already consumed that marker, what is queued
    belongs to the NEXT reply and must survive."""
    peer = _FakePeer()
    peer.extra["tts_track"] = _FakeTrack()
    gate = asyncio.Event()
    task, q, track = await _start_tts(monkeypatch, peer, _SpeakAtEnd(gate))
    try:
        q.put_nowait("A")
        q.put_nowait(None)
        await _settle()            # provider now holds "A", marker consumed
        track.halt()               # barge
        q.put_nowait("B")          # next turn's reply, already queued
        q.put_nowait(None)
        gate.set()
        await _settle(60)
        assert _spoken(track) == "B", (
            f"spoken: {_spoken(track)!r} — expected only the next reply; the "
            "halted round either played on or swallowed the next reply's text"
        )
    finally:
        await _stop(task)


class _SpeakNothingMore:
    """TTS double: a partial frame per text chunk, nothing at the end —
    so a round can end with unflushed audio in the buffer."""

    async def synth(self, text_iter):
        async for _ in text_iter:
            yield b"\x01" * (tts_bridge.TTS_FRAME_BYTES // 2)

    async def aclose(self):
        pass


@pytest.mark.asyncio
async def test_a_round_that_ends_after_the_barge_does_not_flush_its_tail(monkeypatch):
    """Barge while the provider is waiting for more text; the reply then
    ends. The half-frame still buffered must be dropped, not played."""
    peer = _FakePeer()
    peer.extra["tts_track"] = _FakeTrack()
    task, q, track = await _start_tts(monkeypatch, peer, _SpeakNothingMore())
    try:
        q.put_nowait("A")
        await _settle()
        assert track.frames == []      # half a frame buffered, none fed
        track.halt()
        q.put_nowait(None)             # reply_final of the muted reply
        await _settle()
        assert track.frames == [], "audio was fed to the track after the barge"
        assert not track.halt_event.is_set(), "halt flag left set for the next round"
    finally:
        await _stop(task)
