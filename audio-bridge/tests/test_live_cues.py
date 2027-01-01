"""Call cues rendered into the call's own audio (live_cues.py, docs/LIVE_VOICE.md "Call cues").

A cue a phone plays through a second player is outside its echo canceller's
reference; here the cues leave in the same track as the agent's voice.
Observed from outside: what the outbound track carries, what the client was
sent."""
import asyncio
import logging
import math

import pytest

from test_live_voice import live_call, until  # puts audio-bridge/ on the path
import live_assist
import live_cues
import live_protocol as proto
from fake_realtime import FakeProxy
from live_io import FRAME_BYTES
from test_handover_spoken import Seq, answered, ask, barrier, delegations, sage_server
from tts_bridge import PCMTrack

RATE = proto.SAMPLE_RATE


def samples(pcm):
    return [int.from_bytes(pcm[i:i + 2], "little", signed=True) for i in range(0, len(pcm) - 1, 2)]


def peak(pcm):
    return max((abs(s) for s in samples(pcm)), default=0)


def queued(track):
    """Queued frames as (item or None, pcm), oldest first, without consuming them."""
    return [f if isinstance(f, tuple) else (None, f) for f in list(track._frame_queue._queue)]  # noqa: SLF001


# ── the cue PCM ────────────────────────────────────────────────────────

@pytest.mark.parametrize("name", [live_cues.READY, live_cues.HANDOVER, live_cues.ANSWER])
def test_cues_are_quiet_click_free_and_whole_frames(name):
    pcm = live_cues.pcm(name, RATE, FRAME_BYTES)
    assert len(pcm) % FRAME_BYTES == 0
    length = max(at + dur for _, at, dur in live_cues.notes(name))
    assert len(pcm) // 2 == math.ceil(length * RATE / (FRAME_BYTES // 2)) * (FRAME_BYTES // 2)
    # About -24 dBFS peak, as the web's call cues.
    assert abs(peak(pcm) / 32767 - live_cues.PEAK) < 0.004
    s = samples(pcm)
    assert abs(s[0]) < 50 and all(v == 0 for v in s[int(length * RATE) + 1:])


def test_the_ready_tone_is_the_listening_chime_notes():
    # src/audio/shared/feedback.ts 'listening': 440 Hz then 523 Hz.
    assert [hz for hz, _, _ in live_cues.notes(live_cues.READY)] == [440.0, 523.0]
    assert [hz for hz, _, _ in live_cues.notes(live_cues.ANSWER)] == [494.0, 659.0]
    assert [hz for hz, _, _ in live_cues.notes(live_cues.HANDOVER)] == [294.0]


def test_declared_modes():
    assert live_cues.mode("stream") == live_cues.STREAM
    assert live_cues.mode("output") == live_cues.OUTPUT
    for other in (None, "", "STREAM", 1, True):
        assert live_cues.mode(other) == live_cues.LEGACY


def test_mix_saturates_and_keeps_length():
    loud = (30000).to_bytes(2, "little", signed=True) * 4
    mixed = live_cues.mix(loud, loud[:4])
    assert len(mixed) == len(loud)
    assert samples(mixed) == [32767, 32767, 30000, 30000]


# ── the track mixes, queues nothing ───────────────────────────────────

@pytest.mark.asyncio
async def test_an_overlay_mixes_over_queued_reply_audio_without_moving_it():
    track = PCMTrack(sample_rate=RATE, max_frames=100)
    seen = []
    track.on_live_frame = lambda item, pcm: seen.append(item)
    voice = (1000).to_bytes(2, "little", signed=True) * (FRAME_BYTES // 2)
    for _ in range(3):
        track.feed(voice, item="r1")
    cue = live_cues.pcm(live_cues.HANDOVER, RATE, FRAME_BYTES)
    track.overlay(cue)
    assert track.queued_frames() == 3                 # nothing was queued
    out = [(await track.recv()).to_ndarray().tobytes() for _ in range(3)]
    assert seen == ["r1", "r1", "r1"]                 # the reply's frames keep their item
    expected = [live_cues.mix(voice, cue[i * FRAME_BYTES:(i + 1) * FRAME_BYTES]) for i in range(3)]
    assert out == expected
    # The rest of the cue goes out over silence, then nothing.
    rest = b"".join([(await track.recv()).to_ndarray().tobytes() for _ in range(len(cue) // FRAME_BYTES - 3)])
    assert rest == cue[3 * FRAME_BYTES:]
    assert not any((await track.recv()).to_ndarray().tobytes())


# ── when the session sounds them ──────────────────────────────────────

def overlay(call):
    return bytes(call.track._overlay)  # noqa: SLF001


@pytest.mark.asyncio
async def test_a_client_without_callcues_hears_the_ready_tone_once_in_the_call_audio(monkeypatch):
    server = sage_server(monkeypatch)
    async with live_call(server) as call:
        await until(lambda: call.of("listening"))
        assert overlay(call) == live_cues.pcm(live_cues.READY, RATE, FRAME_BYTES)
        call.track._overlay.clear()  # noqa: SLF001
        # A reconnect to the voice server is not a new call: no second tone.
        await server.drop()
        await until(lambda: call.states().count("ready") == 2)
        await until(lambda: len(call.of("listening")) >= 2)
        await asyncio.sleep(.05)
        assert overlay(call) == b""


@pytest.mark.asyncio
async def test_a_data_channel_that_opens_late_gets_the_tone_when_it_hears_ready(monkeypatch):
    server = sage_server(monkeypatch)
    async with live_call(server) as call:
        await until(lambda: call.of("listening"))
        call.track._overlay.clear()  # noqa: SLF001
        call.session.on_data_channel_open()               # re-announced: listening again
        await asyncio.sleep(.02)
        assert overlay(call) == b""                        # still once per call


@pytest.mark.asyncio
async def test_a_client_that_plays_its_own_cues_gets_none_in_the_call_audio(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy, start={"callCues": "output"}) as call:
        await until(lambda: call.of("listening"))
        await ask(server, proxy, seq)
        await answered(server, proxy)
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r2", utterance_id="u",
                          action="speak", text="Dentist", admitted=[dict(kind="result", id="c")])
        await until(lambda: "answering" in delegations(call))
        assert overlay(call) == b"" and call.track.queued_frames() == 0


@pytest.mark.asyncio
async def test_a_meeting_gets_no_cues(monkeypatch):
    server = sage_server(monkeypatch)
    server.trace[1]["session"]["sage"].update(speak="when_addressed")
    async with live_call(server, meeting="Atlas", start={"callCues": "stream"}) as call:
        await until(lambda: call.of("listening"))
        await asyncio.sleep(.05)
        assert overlay(call) == b"" and call.track.queued_frames() == 0


@pytest.mark.asyncio
async def test_a_legacy_client_gets_the_answer_cue_before_the_answer_and_no_answering_event(monkeypatch):
    """The installed iPhone build sounds its own answer cue on ``answering``
    through a second player; it is not told, and the cue is queued in the
    call audio ahead of the answer's first frame instead."""
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await until(lambda: call.of("listening"))
        call.track._overlay.clear()  # noqa: SLF001
        call.track.on_live_frame = lambda *_: None        # frames fed with an item keep it in the queue
        await ask(server, proxy, seq)
        assert overlay(call) == b""                       # its own hand-over cue is not doubled
        await answered(server, proxy)
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r2", utterance_id="u",
                          action="speak", text="Dentist", admitted=[dict(kind="result", id="c")])
        cue = live_cues.pcm(live_cues.ANSWER, RATE, FRAME_BYTES)
        gap = live_cues.silence(live_cues.ANSWER_GAP_S, RATE, FRAME_BYTES)
        await until(lambda: call.track.queued_frames() == (len(cue) + len(gap)) // FRAME_BYTES)
        await server.reply_audio(bytes(9600), response_id="resp_r2", item_id="r2")
        await until(lambda: any(item == "r2" for item, _ in queued(call.track)))
        frames = queued(call.track)
        head = frames[:(len(cue) + len(gap)) // FRAME_BYTES]
        assert all(item is None for item, _ in head)      # not reply audio: no playout marker counts it
        assert b"".join(pcm for _, pcm in head) == cue + gap
        assert [item for item, _ in frames[len(head):]] == ["r2"] * (9600 // FRAME_BYTES)
        await barrier(server, call, seq)
        assert delegations(call) == ["started", "finished"]


@pytest.mark.asyncio
async def test_legacy_cues_off_restores_the_answering_event_and_renders_nothing(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_LEGACY_CUES", "0")
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await until(lambda: call.of("listening"))
        await ask(server, proxy, seq)
        await answered(server, proxy)
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r2", utterance_id="u",
                          action="speak", text="Dentist", admitted=[dict(kind="result", id="c")])
        await until(lambda: "answering" in delegations(call))
        assert overlay(call) == b"" and call.track.queued_frames() == 0


@pytest.mark.asyncio
async def test_a_stream_client_hears_every_cue_in_the_call_audio(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy, start={"callCues": "stream"}) as call:
        await until(lambda: call.of("listening"))
        assert overlay(call) == live_cues.pcm(live_cues.READY, RATE, FRAME_BYTES)
        call.track._overlay.clear()  # noqa: SLF001
        await ask(server, proxy, seq)
        assert overlay(call) == live_cues.pcm(live_cues.HANDOVER, RATE, FRAME_BYTES)
        await answered(server, proxy)
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r2", utterance_id="u",
                          action="speak", text="Dentist", admitted=[dict(kind="result", id="c")])
        await until(lambda: "answering" in delegations(call))
        assert call.track.queued_frames() > 0


@pytest.mark.asyncio
async def test_no_answer_cue_once_the_answer_audio_is_already_playing(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy, start={"callCues": "stream"}) as call:
        await until(lambda: call.of("listening"))
        await ask(server, proxy, seq)
        await answered(server, proxy)
        await server.reply_audio(bytes(9600), response_id="resp_r2", item_id="r2")
        await until(lambda: call.track.queued_frames() > 0)
        before = call.track.queued_frames()
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r2", utterance_id="u",
                          action="speak", text="Dentist", admitted=[dict(kind="result", id="c")])
        await until(lambda: "answering" in delegations(call))
        assert call.track.queued_frames() == before       # nothing inserted mid-answer


# ── what became of an utterance that interrupted a reply ──────────────

def _link():
    link = live_assist.BridgeLink.__new__(live_assist.BridgeLink)
    link.interrupters = {}
    link.port = None
    return link


def test_an_interrupter_removed_as_self_speech_is_logged(caplog):
    link = _link()
    link.watch_interrupter("u7", "r3", "barge_in")
    with caplog.at_level(logging.INFO):
        link._interrupter_outcome(dict(type="assist.dropped", utterance_id="u7", text="Sure, your", reason="self_speech"))
    line, = [r.getMessage() for r in caplog.records if "interruption of reply" in r.getMessage()]
    assert "r3" in line and "barge_in" in line and "u7" in line
    assert "self_speech_removed_all=True" in line and "chars=10" in line
    assert link.interrupters == {}


def test_an_interrupter_kept_is_logged_with_what_was_stripped(caplog):
    link = _link()
    link.watch_interrupter("u8", "r4", "barge_in")
    with caplog.at_level(logging.INFO):
        link._interrupter_outcome(dict(type="assist.stripped", utterance_id="u8", text="Sure.", reason="self_speech"))
        link._interrupter_outcome(dict(type="assist.transcript", utterance_id="u8", text="stop"))
        link._interrupter_outcome(dict(type="assist.transcript", utterance_id="u8", text="stop there"))
    lines = [r.getMessage() for r in caplog.records if "interruption of reply" in r.getMessage()]
    assert len(lines) == 1                              # once per interrupting utterance
    assert "transcript kept" in lines[0] and "self_speech_removed_all=False" in lines[0]
    assert "chars=4" in lines[0] and "self_speech_stripped_chars=5" in lines[0]


def test_other_utterances_are_not_logged(caplog):
    link = _link()
    with caplog.at_level(logging.INFO):
        link._interrupter_outcome(dict(type="assist.dropped", utterance_id="u1", text="x", reason="self_speech"))
    assert not [r for r in caplog.records if "interruption of reply" in r.getMessage()]


@pytest.mark.asyncio
async def test_the_session_names_the_interrupting_utterance(monkeypatch, caplog):
    server, seq = sage_server(monkeypatch, "client"), Seq()
    async with live_call(server) as call:
        await until(lambda: call.of("listening"))
        watched = []
        monkeypatch.setattr(call.session.link, "watch_interrupter", lambda *a: watched.append(a))
        with caplog.at_level(logging.INFO):
            await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r5", utterance_id="u0", action="speak")
            await server.send("sage.unit", seq=seq(), input_seq=2, n=2, reply_id="r5", utterance_id="u9", action="listen")
            await server.send("sage.reply.done", seq=seq(), reply_id="r5", utterance_id="u0", text="Sure", last_seq=1,
                              reason="interrupted", cause="barge_in", evidence={})
            await until(lambda: watched)
    assert watched == [("u9", "r5", "barge_in")]
    assert any("interrupter=u9" in r.getMessage() for r in caplog.records)


# ── an idle track: nothing playing before the call's first audio ──────

@pytest.mark.asyncio
async def test_the_ready_tone_goes_out_as_real_frames_on_an_idle_track(monkeypatch):
    """Nothing is queued when the call becomes ready; the tone is not deferred
    to later audio: the track's very next frames carry it (an idle track
    sends silence frames all along, so the client's playout is running)."""
    server = sage_server(monkeypatch)
    async with live_call(server) as call:
        await until(lambda: call.of("listening"))
        assert call.track.queued_frames() == 0
        tone = live_cues.pcm(live_cues.READY, RATE, FRAME_BYTES)
        out = b"".join([(await call.track.recv()).to_ndarray().tobytes() for _ in range(len(tone) // FRAME_BYTES)])
        assert out == tone
        assert not any((await call.track.recv()).to_ndarray().tobytes())   # then silence frames


@pytest.mark.asyncio
async def test_the_first_answer_leaves_within_its_cue_of_the_first_audio_on_an_idle_track(monkeypatch):
    """A call whose first reply is the hand-over's answer: from the server's
    first audio (with the unit admitting the result) to the answer's first
    frame on the wire is the answer cue and its gap (240 ms), nothing more."""
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await until(lambda: call.of("listening"))
        call.track._overlay.clear()  # noqa: SLF001 — the ready tone went out long ago
        items = []
        call.track.on_live_frame = lambda item, _pcm: items.append(item)
        await ask(server, proxy, seq)
        await answered(server, proxy)
        assert call.track.queued_frames() == 0           # idle: nothing has played on this call
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r2", utterance_id="u",
                          action="speak", text="Dentist", admitted=[dict(kind="result", id="c")])
        await server.reply_audio(bytes(9600), response_id="resp_r2", item_id="r2")
        await until(lambda: call.track.queued_frames() > 12)
        start = asyncio.get_running_loop().time()
        frames = 0
        while not items:
            await call.track.recv()
            frames += 1
        elapsed = asyncio.get_running_loop().time() - start
    cue = (len(live_cues.pcm(live_cues.ANSWER, RATE, FRAME_BYTES))
           + len(live_cues.silence(live_cues.ANSWER_GAP_S, RATE, FRAME_BYTES))) // FRAME_BYTES
    assert frames == cue + 1                              # the answer's first frame follows the cue directly
    assert elapsed < cue * 0.02 + 0.1, elapsed            # paced in real time: 240 ms plus a small bound
