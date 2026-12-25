"""Recording a live call (live_recording.py + its wiring in live_voice.py),
against the fake Realtime server and a fake capture API: the capture's
lifecycle (open, close, abnormal end, reconnect in the same capture),
both directions of audio time-aligned with an interruption reflected,
transcript lines, the digest handed to ask_agent with the spoken result
capped, camera frames forwarded the Realtime way and kept, and the drop
when the model link is busy."""

import asyncio
import base64
import contextlib
import io
import json
import os
import sys
import wave

import numpy as np
import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fake_realtime import FakeCaptures, FakeProxy, FakeRealtimeServer  # noqa: E402
from fakes import dominant_hz, rms, serve, tone  # noqa: E402

import live_frames  # noqa: E402
import live_protocol as proto  # noqa: E402
import live_recording  # noqa: E402
import live_session
import live_voice  # noqa: E402
from agent_turn import AgentReply, AgentTurns  # noqa: E402
from live_recording import LiveRecorder, StereoAligner, encode_segment, wav_bytes  # noqa: E402
from live_sinks import SinkDeps, sinks_for
from live_io import RtcIO
from live_context import StartContext
from live_voice import LiveConfig, LiveSession  # noqa: E402
from tts_bridge import PCMTrack  # noqa: E402

RATE = 24000
JPEG = b"\xff\xd8\xff\xe0" + bytes(range(256)) * 300 + b"\xff\xd9"   # ~77 KB, JPEG magic


def wav_encode(pcm):
    return wav_bytes(pcm), "audio/wav"


def stereo_of(segments):
    """All recorded segments (WAV) → (left, right) int16 arrays."""
    left, right = [], []
    for seq in sorted(segments):
        with wave.open(io.BytesIO(segments[seq]["bytes"])) as w:
            assert (w.getnchannels(), w.getframerate(), w.getsampwidth()) == (2, RATE, 2)
            a = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
        left.append(a[0::2])
        right.append(a[1::2])
    return np.concatenate(left), np.concatenate(right)


async def until(predicate, timeout=4.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("condition not reached in time")
        await asyncio.sleep(0.005)


class _Peer:
    def __init__(self):
        self.peer_id = "rec-test-peer-0001"
        self.closed = False
        self.extra = {}

    def touch(self):
        pass


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(live_session, "RECONNECT_BASE_S", 0.02)
    monkeypatch.setattr(live_session, "RECONNECT_MAX_S", 0.05)
    monkeypatch.setattr(live_recording, "UPLOAD_RETRY_BASE_S", 0.01)
    monkeypatch.setattr(live_recording, "UPLOAD_RETRY_MAX_S", 0.02)


# ── the aligner, on a fake clock ──────────────────────────────────────

class Clock:
    def __init__(self):
        self.t = 100.0

    def __call__(self):
        return self.t


def test_aligner_places_both_channels_on_one_clock_and_pads_holes():
    clock = Clock()
    a = StereoAligner(clock)
    user = tone(RATE, 0.02, 300)
    model = tone(RATE, 0.02, 900)
    # 1 s of both, 20 ms at a time.
    for _ in range(50):
        clock.t += 0.02
        a.feed(0, user)
        a.feed(1, model)
    # The user's mic drops out for 2 s while the model keeps playing.
    for _ in range(100):
        clock.t += 0.02
        a.feed(1, model)
    # …and comes back.
    for _ in range(50):
        clock.t += 0.02
        a.feed(0, user)
        a.feed(1, model)
    a.flush_pending()
    st = np.frombuffer(a.take(), dtype=np.int16)
    left, right = st[0::2], st[1::2]
    assert abs(len(left) - 4 * RATE) <= RATE // 50
    # The hole is silence at its own time, and what follows is where it was.
    assert rms(left[int(1.3 * RATE):int(2.7 * RATE)].tobytes()) == 0
    assert dominant_hz(left[int(3.1 * RATE):int(3.9 * RATE)].tobytes(), RATE) == pytest.approx(300, abs=5)
    assert dominant_hz(right[: 4 * RATE - 1000].tobytes(), RATE) == pytest.approx(900, abs=5)


def test_aac_segment_is_a_self_contained_stereo_file():
    av = pytest.importorskip("av")
    st = np.zeros(RATE * 2, dtype=np.int16)
    st[0::2] = np.frombuffer(tone(RATE, 1.0, 300), dtype=np.int16)
    data, mime = encode_segment(st.tobytes())
    assert mime == "audio/mp4" and data[4:8] == b"ftyp"
    with av.open(io.BytesIO(data)) as c:
        s = c.streams.audio[0]
        assert (s.codec_context.name, s.channels, s.rate) == ("aac", 2, RATE)


# ── the recorder against the capture API ──────────────────────────────

@pytest.mark.asyncio
async def test_recorder_lifecycle_segments_frames_lines_and_stop_last(monkeypatch):
    monkeypatch.setattr(live_recording, "SEGMENT_S", 0.5)
    caps = FakeCaptures()
    caps.fail_next = {"segment": 2, "frames": 1}         # a busy proxy is retried
    async with serve(caps.routes) as base:
        clock = Clock()
        rec = LiveRecorder(base, "parley:chat-1", clock=clock, wall=lambda: 1797000000.0, encode=wav_encode)
        opened = []
        rec.on_open = opened.append
        rec.start()
        await until(lambda: rec.capture_id is not None)
        assert opened == ["cap_1797000000000_abcdef"]
        assert caps.created == [{"kind": "live-call", "title": rec_title(), "diarize": False,
                                 "auto_ingest": False, "linked_chat": "parley:chat-1"}]
        assert [c["action"] for c in caps.calls[:2]] == ["create", "activate"]
        assert caps.calls[0]["client"] == "live-bridge"
        for _ in range(60):                               # 1.2 s
            clock.t += 0.02
            rec.feed_user(tone(RATE, 0.02, 300))
            rec.feed_model(tone(RATE, 0.02, 900))
        assert rec.add_frame(JPEG)
        rec.add_line(role="user", item_id="item_u1", text=" Hello there ", t_ms=120)
        rec.add_line(role="assistant", item_id="item_a1", text="Hi.", t_ms=900, interrupted=True)
        rec.add_line(role="user", item_id="item_u2", text="   ")      # nothing said: nothing kept
        await rec.close("hung up")
    assert caps.calls[-1] == {"action": "stop"}
    # Two full 0.5 s segments while the call ran, the tail at close.
    assert sorted(caps.segments) == [0, 1, 2]
    assert [caps.segments[i]["t0_ms"] for i in (0, 1, 2)] == [0, 500, 1000]
    assert all(s["mime"] == "audio/wav" and len(s["sha256"]) == 64 for s in caps.segments.values())
    left, right = stereo_of(caps.segments)
    assert dominant_hz(left.tobytes(), RATE) == pytest.approx(300, abs=5)
    assert dominant_hz(right.tobytes(), RATE) == pytest.approx(900, abs=5)
    assert caps.frames == [{"t_ms": 1200, "bytes": JPEG, "type": "image/jpeg"}]
    assert caps.lines == [
        {"item_id": "item_u1", "role": "user", "text": "Hello there", "t_ms": 120, "at": 1797000000120},
        {"item_id": "item_a1", "role": "assistant", "text": "Hi.", "t_ms": 900, "at": 1797000000900, "interrupted": True},
    ]
    assert {"ended": {"t_ms": 1200, "reason": "hung up"}} in caps.notes
    assert {"counters": {"frames_lost_upload": 0, "segments_lost_upload": 0, "items_before_start": 0}} in caps.notes


def rec_title():
    from datetime import datetime
    return "Live call " + datetime.fromtimestamp(1797000000).strftime("%Y-%m-%d %H:%M")


@pytest.mark.asyncio
async def test_no_capture_means_no_recording_and_nothing_breaks():
    caps = FakeCaptures(create_status=500)
    async with serve(caps.routes) as base:
        rec = LiveRecorder(base, None, encode=wav_encode)
        rec.start()
        await until(lambda: rec.failed)
        rec.feed_user(tone(RATE, 0.1))
        rec.add_frame(JPEG)
        await asyncio.wait_for(rec.close(), 3)
    assert "linked_chat" not in caps.created[0]
    assert [c["action"] for c in caps.calls] == ["create"] * 3


@pytest.mark.asyncio
async def test_frames_beyond_the_queue_are_dropped_and_counted(monkeypatch):
    monkeypatch.setattr(live_recording, "MAX_QUEUED_FRAMES", 3)
    rec = LiveRecorder("http://127.0.0.1:9", None)
    # Begun (the clock runs) but its uploader never drains: a stand-in task.
    rec._task = asyncio.get_running_loop().create_future()  # noqa: SLF001
    kept = [rec.add_frame(JPEG) for _ in range(5)]
    assert kept == [True, True, True, False, False]
    assert (rec.frames_kept, rec.frames_lost) == (3, 2)


# ── a whole call ──────────────────────────────────────────────────────

@contextlib.asynccontextmanager
async def recorded_call(server, *, proxy=None, segment_s=60.0):
    caps = FakeCaptures()
    async with contextlib.AsyncExitStack() as stack:
        base = await stack.enter_async_context(serve(server.routes))
        cap_base = await stack.enter_async_context(serve(caps.routes))
        agent = agent_task = None
        if proxy is not None:
            proxy_base = await stack.enter_async_context(serve(proxy.routes))
            agent = AgentTurns(proxy_base, "chat-1")
            agent_task = asyncio.create_task(agent.run())
        peer, sent = _Peer(), []
        track = PCMTrack(sample_rate=RATE, max_frames=live_voice.MAX_PLAYBACK_FRAMES)
        rec = LiveRecorder(cap_base, "chat-1", encode=wav_encode)
        context = StartContext.admit(LiveConfig(url=base + "/v1/realtime", save="full"), peer.peer_id, {}, chat_id="chat-1")
        sinks = sinks_for(context, SinkDeps(lambda *_: agent, lambda *_: rec))
        session = LiveSession(context, RtcIO(peer, track, lambda _p, payload: (sent.append(payload), True)[1]), sinks)
        rec.start()
        task = asyncio.create_task(session.run())
        try:
            await until(lambda: session._ready)  # noqa: SLF001
            yield session, track, rec, caps, sent, peer
        finally:
            peer.closed = True
            for t in (task, agent_task):
                if t is not None:
                    t.cancel()
            await asyncio.gather(*[t for t in (task, agent_task) if t is not None], return_exceptions=True)
            await asyncio.wait_for(caps.stopped.wait(), 5)


async def play(track, seconds):
    """Pull the outbound track like the WebRTC sender does."""
    for _ in range(int(seconds / 0.02)):
        await track.recv()


@pytest.mark.asyncio
async def test_call_records_what_the_user_heard_and_the_transcript():
    server = FakeRealtimeServer()
    async with recorded_call(server) as (session, track, rec, caps, sent, peer):
        await until(lambda: any(e.get("type") == "live-recording" for e in sent))
        assert {"type": "live-recording", "state": "on", "capture_id": "cap_1797000000000_abcdef"} in sent
        await server.user_speaks("What time is it?", item_id="item_u1")
        await server.start_reply("resp_1", "item_a1")
        await server.reply_audio(tone(RATE, 2.0, 900), "resp_1", "item_a1")
        await until(lambda: track.queued_frames() > 90)
        await play(track, 0.5)                          # half a second was heard…
        await server.user_speaks("Stop.", item_id="item_u2")   # …then the user cut in
        await until(lambda: server.sent("response.cancel"))
        await server.finish_reply("It is ten past three, and the weather is", "resp_1", "item_a1")
        await play(track, 0.5)                          # what follows is silence
        rec.feed_user(tone(RATE, 0.02, 300))
    trunc = server.sent("conversation.item.truncate")[0]
    assert trunc["item_id"] == "item_a1" and 380 <= trunc["audio_end_ms"] <= 600
    left, right = stereo_of(caps.segments)
    loud = np.flatnonzero(np.abs(right) > 2000)
    heard_s = (loud[-1] - loud[0]) / RATE
    assert 0.35 <= heard_s <= 0.65                      # NOT the two seconds generated
    lines = {(l["role"], l["item_id"]): l for l in caps.lines}
    assert lines[("user", "item_u1")]["text"] == "What time is it?"
    assert lines[("user", "item_u2")]["text"] == "Stop."
    cut = lines[("assistant", "item_a1")]
    assert cut["interrupted"] is True and cut["text"].startswith("It is ten past three")
    # Lines are placed when their item began, so they read in order.
    assert lines[("user", "item_u1")]["t_ms"] <= cut["t_ms"] <= lines[("user", "item_u2")]["t_ms"]


@pytest.mark.asyncio
async def test_a_reply_the_server_cuts_by_itself_is_cut_in_the_recording():
    server = FakeRealtimeServer()
    async with recorded_call(server) as (session, track, rec, caps, sent, peer):
        await server.start_reply("resp_1", "item_a1")
        await server.reply_audio(tone(RATE, 2.0, 900), "resp_1", "item_a1")
        await until(lambda: track.queued_frames() > 90)
        await play(track, 0.3)
        await server.cancel_reply("resp_1")             # its own barge-in detection
        await until(lambda: server.sent("conversation.item.truncate"))
        assert track.queued_frames() == 0
        assert not server.sent("response.cancel")       # it already stopped
        assert {"type": "live-interrupted"} in sent
        await server.reply_audio(tone(RATE, 0.5, 900), "resp_1", "item_a1")   # late deltas: dropped
        await asyncio.sleep(0.05)
        assert track.queued_frames() == 0
        await play(track, 0.3)
    left, right = stereo_of(caps.segments)
    loud = np.flatnonzero(np.abs(right) > 2000)
    assert 0.2 <= (loud[-1] - loud[0]) / RATE <= 0.4


@pytest.mark.asyncio
async def test_reconnect_keeps_one_capture_and_says_where():
    server = FakeRealtimeServer()
    async with recorded_call(server) as (session, track, rec, caps, sent, peer):
        await server.drop()
        await until(lambda: len(server.connections) == 2 and session._ready)  # noqa: SLF001
    assert len(caps.created) == 1
    assert [n for n in caps.notes if "reconnect" in n][0]["reconnect"]["connection"] == 2
    assert caps.calls[-1] == {"action": "stop"}


@pytest.mark.asyncio
async def test_server_gone_for_good_closes_the_capture(monkeypatch):
    monkeypatch.setattr(live_session, "MAX_CONNECT_FAILURES", 2)
    server = FakeRealtimeServer()
    caps = FakeCaptures()
    async with serve(caps.routes) as cap_base:
        async with serve(server.routes) as base:
            peer = _Peer()
            track = PCMTrack(sample_rate=RATE, max_frames=100)
            rec = LiveRecorder(cap_base, "chat-1", encode=wav_encode)
            rec.start()
            context = StartContext.admit(LiveConfig(url=base + "/v1/realtime", save="full"), peer.peer_id, {}, chat_id="chat-1")
            sinks = sinks_for(context, SinkDeps(lambda *_: None, lambda *_: rec))
            session = LiveSession(context, RtcIO(peer, track, lambda *_: True), sinks)
            task = asyncio.create_task(session.run())
            await until(lambda: session._ready)  # noqa: SLF001
            server.refuse = 503                  # busy: retried…
            await server.drop()
            await asyncio.wait_for(task, 5)      # …until the bridge gives up
            await asyncio.wait_for(caps.stopped.wait(), 5)
    ended = [n["ended"] for n in caps.notes if "ended" in n][0]
    # 503 is the server saying it is full: the call says so, not "unreachable".
    assert "busy" in ended["reason"]
    assert len(server.connections) == 2          # the drop, then a 503 retried before giving up


# ── ask_agent: the digest out, the spoken result back ─────────────────

def test_digest_is_short_plain_and_last_lines_first_to_go():
    lines = [("user", "Book the  dentist\nfor me"), ("assistant", "Which day?"), ("user", "Friday.")]
    out = live_voice.with_digest("Book the dentist on Friday", lines)
    assert out == (
        "[Live call, the last things said (most recent last)]\n"
        "User: Book the dentist for me\nVoice: Which day?\nUser: Friday.\n\n"
        "[Request from the live call]\nBook the dentist on Friday"
    )
    assert live_voice.with_digest("x", []) == "x"
    long = [("user", "a" * 900), ("assistant", "b" * 900), ("user", "c" * 100)]
    out = live_voice.with_digest("go", long)
    assert "a" * 900 not in out and "b" * 900 in out and len(out) < live_voice.DIGEST_MAX_CHARS + 120


def test_handover_frames_the_configured_agent_even_before_transcript_arrives():
    request = "Check Atlas's calendar"
    prompt = live_voice.with_digest(request, [], agent_label="Atlas")
    assert "“Atlas” refers to you, the agent" in prompt
    assert "The speaker is the owner" in prompt
    assert "Check Atlas’s calendar” means check the owner’s calendar" in prompt
    assert prompt.endswith("[Request from the live call]\n" + request)


def test_sent_parts_split_the_agent_text_into_request_and_call_lines():
    from live_session import sent_parts
    lines = [("user", "Book the  dentist"), ("assistant", "Which day?")]
    prompt = live_voice.with_digest("Book it\nfor Friday", lines, agent_label="Atlas")
    request, context = sent_parts(prompt)
    # The preamble is part of the request; the call lines are exactly as sent.
    assert request.startswith("[Live call: “Atlas” refers to you, the agent.")
    assert request.endswith("\nBook it\nfor Friday")
    assert context == ["User: Book the dentist", "Voice: Which day?"]
    # Nothing is lost but the two section headers.
    preamble, _, asked = request.partition("\n")
    assert prompt == ("[Live call, the last things said (most recent last)]\n" + preamble + "\n"
                      + "\n".join(context) + "\n\n[Request from the live call]\n" + asked)
    # No digest: all of it is the request.
    assert sent_parts("Just this") == ("Just this", [])
    # Sage path: the library's wrapper already framed the request.
    wrapped = live_voice.with_digest("[Atlas refers to you, the agent.]\nCheck it", lines)
    assert sent_parts(wrapped) == ("[Atlas refers to you, the agent.]\nCheck it",
                                   ["User: Book the dentist", "Voice: Which day?"])


def test_sent_parts_keeps_a_meeting_notice_in_the_request():
    from live_session import sent_parts
    inner = "[Recent meeting transcript]\nAna: budget?\nBo: later\n\n\n[Request from the meeting]\nCheck the budget"
    prompt = live_voice.MEETING_PREAMBLE + inner
    request, context = sent_parts(prompt)
    assert request == live_voice.MEETING_PREAMBLE + "Check the budget"
    assert context == ["Ana: budget?", "Bo: later"]


@pytest.mark.asyncio
async def test_completion_tolerates_rows_without_the_sent_fields():
    import live_sinks

    class Agent:
        rows = []

        async def append_spoken(self, row):
            self.rows.append(row)

    agent = Agent()
    old = dict(version=1, live_call="c", generation=1, kind="delegate", user_message_id="u",
               request="Book it", context=["User: hi"], pictures=2)
    await live_sinks.complete(agent, old, "Booked.", spoken="yes")
    update = agent.rows[0]["completion"]
    assert update["answer"] == "Booked." and update["spoken"] == "yes"
    assert "sent_request" not in update and "answered_ms" not in update


def test_spoken_result_is_plain_and_capped():
    md = "## Tomorrow\n\n- **Standup** at 9 ([invite](https://x.example/1))\n- Review at `2pm`\n\n| a | b |\n|---|---|\n"
    assert live_voice.plain_text(md) == "Tomorrow. Standup at 9 (invite). Review at 2pm. a b"
    long = "This is a sentence. " * 60
    out = live_voice.spoken(long)
    assert len(out) <= live_voice.MAX_SPOKEN_RESULT_CHARS and out.endswith("sentence.…")
    tool = live_voice.spoken_tool_output(AgentReply(False, text="**partial**", error="slow"))
    assert tool == {"error": "slow", "partial_reply": "partial"}


@pytest.mark.asyncio
async def test_ask_agent_carries_the_digest_and_the_lines_are_recorded():
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with recorded_call(server, proxy=proxy) as (session, track, rec, caps, sent, peer):
        await session.update_profile(session.identity.updated({"agentLabel": "Atlas"}))
        await server.user_speaks("Can you check my calendar for tomorrow?", item_id="item_u1")
        await server.say("Sure, one moment.", tone(RATE, 0.1), "resp_1", "item_a1")
        await server.call_function("ask_agent", {"request": "What is on the calendar tomorrow?"})
        await asyncio.wait_for(proxy.posted.wait(), 3)
        text = proxy.posts[0]["text"]
        assert text.startswith("[Live call, the last things said")
        assert "“Atlas” refers to you, the agent" in text
        assert "User: Can you check my calendar for tomorrow?\nVoice: Sure, one moment." in text
        assert text.endswith("[Request from the live call]\nWhat is on the calendar tomorrow?")
        await proxy.agent_replies("You have **one** meeting: [standup](https://cal/1) at 9.")
        await until(lambda: server.sent("response.create"))
        out = json.loads(server.sent("conversation.item.create")[-1]["item"]["output"])
        assert out == {"reply": "You have one meeting: standup at 9."}
    assert [l["text"] for l in caps.lines] == ["Can you check my calendar for tomorrow?", "Sure, one moment."]


# ── camera frames ─────────────────────────────────────────────────────

def test_frame_assembly_newest_only():
    asm = live_frames.FrameAssembler()
    a = live_frames.split_frame(1, JPEG, piece=20000)
    b = live_frames.split_frame(2, JPEG, piece=20000)
    assert len(a) > 3
    for m in a[:-1]:
        assert asm.feed(m) is None
    assert asm.feed(b[0]) is None                # a newer frame abandons the old one
    assert asm.feed(a[-1]) is None               # the old frame's straggler is ignored
    frames = [f for f in (asm.feed(m) for m in b[1:]) if f]
    assert len(frames) == 1 and frames[0].jpeg == JPEG and frames[0].id == 2
    assert (asm.completed, asm.abandoned) == (1, 1)
    assert asm.feed({"type": "live-frame", "id": 3, "part": 0, "parts": 1,
                     "data": base64.b64encode(b"not a jpeg").decode()}) is None
    assert asm.rejected == 1


@pytest.mark.asyncio
async def test_frames_go_to_the_model_the_realtime_way_and_all_are_kept():
    server = FakeRealtimeServer()
    async with recorded_call(server) as (session, track, rec, caps, sent, peer):
        for fid in range(3):
            for m in live_frames.split_frame(fid, JPEG):
                session.on_frame_message(m)
            await until(lambda: not session._frame_inflight)  # noqa: SLF001
        await until(lambda: len(server.images()) == 3)
        # Busy link: a frame arriving while the previous one is still being
        # sent is dropped for the model, never queued — and still kept.
        session._frame_inflight = True  # noqa: SLF001
        for m in live_frames.split_frame(9, JPEG):
            session.on_frame_message(m)
        session._frame_inflight = False  # noqa: SLF001
        assert session.frames_dropped == 1
    expected = "data:image/jpeg;base64," + base64.b64encode(JPEG).decode()
    assert server.images() == [expected] * 3
    item = server.sent("conversation.item.create")[0]["item"]
    assert item == {"type": "message", "role": "user", "content": [{"type": "input_image", "image_url": expected}]}
    assert not server.sent("response.create")    # a frame is context, not a turn
    assert len(caps.frames) == 4 and all(f["bytes"] == JPEG for f in caps.frames)
    counters = [n["counters"] for n in caps.notes if "counters" in n and "frames_forwarded" in n["counters"]][0]
    assert counters["frames_forwarded"] == 3 and counters["frames_dropped_model"] == 1


@pytest.mark.asyncio
async def test_frames_while_disconnected_are_dropped_for_the_model():
    context = StartContext.admit(LiveConfig(url="ws://127.0.0.1:9/x"), _Peer().peer_id, {}, chat_id="chat-1")
    sinks = sinks_for(context, SinkDeps(lambda *_: None, lambda *_: None))
    session = LiveSession(context, RtcIO(_Peer(), PCMTrack(sample_rate=RATE, max_frames=10), lambda *_: True), sinks)
    for m in live_frames.split_frame(0, JPEG):
        session.on_frame_message(m)
    assert session.frames_dropped == 1 and session.frames_forwarded == 0


@pytest.mark.parametrize("save,attached", [("off", 0), ("text", 1)])
def test_camera_frames_ride_a_handover_unless_the_call_is_off_the_record(save, attached):
    # Off the record hands nothing to the agent. A text-only call keeps no
    # recording, but a question handed to the agent carries what the camera
    # saw (2026-12-24: "what is this device?" reached the agent without it).
    context = StartContext.admit(LiveConfig(save=save), _Peer().peer_id, {}, chat_id="chat-1")
    sinks = sinks_for(context, SinkDeps(lambda *_: None, lambda *_: None))
    session = LiveSession(context, RtcIO(_Peer(), None, lambda *_: True), sinks)
    for piece in live_frames.split_frame(1, JPEG):
        session.on_frame_message(piece)
    assert len(session.request_attachments()) == attached


def test_frame_item_shape_lives_in_the_protocol_module():
    assert proto.input_image_item("QUJD") == {
        "type": "conversation.item.create",
        "item": {"type": "message", "role": "user",
                 "content": [{"type": "input_image", "image_url": "data:image/jpeg;base64,QUJD"}]},
    }


# ── frames on an ask_agent request ────────────────────────────────────

def test_request_frame_rule_newest_and_recent_within_the_window_max_three():
    sel = live_frames.select_request_frames
    frames = [(t, b"f%d" % t) for t in (1000, 5000, 9000, 12000, 13000, 14000)]
    # Newest + the most recent earlier ones, oldest first, at most three.
    assert [t for t, _ in sel(frames, 14500)] == [12000, 13000, 14000]
    # Only what lies within 10 s of the request.
    assert [t for t, _ in sel(frames[:3], 14500)] == [5000, 9000]
    # A camera turned off long ago contributes nothing.
    assert sel(frames, 40000) == []
    # Order of the input does not matter; a frame stamped "after now" is now.
    assert [t for t, _ in sel(list(reversed(frames)), 13900)] == [12000, 13000, 14000]
    assert sel(frames, 14500, max_frames=0) == []
    assert (live_frames.REQUEST_FRAMES_MAX, live_frames.REQUEST_FRAME_WINDOW_MS) == (3, 10_000)


@pytest.mark.asyncio
async def test_ask_agent_carries_recent_frames_as_ordinary_image_attachments():
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with recorded_call(server, proxy=proxy) as (session, track, rec, caps, sent, peer):
        frames = [JPEG[:-2] + bytes([i]) + b"\xff\xd9" for i in range(5)]
        for fid, jpeg in enumerate(frames):
            for m in live_frames.split_frame(fid, jpeg):
                session.on_frame_message(m)
            await until(lambda: not session._frame_inflight)  # noqa: SLF001
        await server.call_function("ask_agent", {"request": "What am I holding?"})
        await asyncio.wait_for(proxy.posted.wait(), 3)
        post = proxy.posts[0]
        atts = post["attachments"]
        assert len(atts) == 3
        assert [a["content"] for a in atts] == [
            "data:image/jpeg;base64," + base64.b64encode(j).decode() for j in frames[2:]
        ]
        assert all(a["type"] == "image" and a["mimeType"] == "image/jpeg"
                   and a["fileName"].startswith("camera-") for a in atts)
        assert post["text"].endswith("What am I holding?")
        await proxy.agent_replies("A red mug.")
        await until(lambda: server.sent("response.create"))
    # The attached frames are the recorded ones (same bytes the capture kept).
    kept = [f["bytes"] for f in caps.frames]
    assert all(base64.b64decode(a["content"].split(",", 1)[1]) in kept for a in atts)


@pytest.mark.asyncio
async def test_ask_agent_without_camera_sends_no_attachments_and_a_long_answer_is_capped_plain():
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with recorded_call(server, proxy=proxy) as (session, track, rec, caps, sent, peer):
        await server.call_function("ask_agent", {"request": "Summarise my week"})
        await asyncio.wait_for(proxy.posted.wait(), 3)
        assert "attachments" not in proxy.posts[0]
        long_md = "## Week\n\n" + "\n".join(f"- **Item {i}**: something that happened on day {i}." for i in range(60))
        await proxy.agent_replies(long_md)
        await until(lambda: server.sent("response.create"))
        out = json.loads(server.sent("conversation.item.create")[-1]["item"]["output"])["reply"]
        assert len(out) <= live_voice.MAX_SPOKEN_RESULT_CHARS
        assert "**" not in out and "##" not in out and "- " not in out[:3]


@pytest.mark.asyncio
async def test_close_delivers_the_tail_segment_even_when_a_note_races_it():
    """Regression (real server run, 2026-12-20): the session's counters note
    woke the upload loop, which saw _closing while close() was still
    encoding the tail and ended without it — no audio, no 'ended'."""
    import time as _time

    def slow_wav(pcm):
        _time.sleep(0.3)
        return wav_bytes(pcm), "audio/wav"

    caps = FakeCaptures()
    async with serve(caps.routes) as base:
        clock = Clock()
        rec = LiveRecorder(base, "chat-1", clock=clock, encode=slow_wav)
        rec.start()
        await until(lambda: rec.capture_id is not None)
        for _ in range(50):
            clock.t += 0.02
            rec.feed_user(tone(RATE, 0.02, 300))
        rec.note({"counters": {"frames_forwarded": 0}})
        await asyncio.wait_for(rec.close("hung up"), 5)
    assert sorted(caps.segments) == [0]
    assert {"ended": {"t_ms": 1000, "reason": "hung up"}} in caps.notes
    assert caps.calls[-1] == {"action": "stop"}


@pytest.mark.asyncio
async def test_a_call_that_never_connects_makes_no_capture_and_begin_starts_the_clock():
    caps = FakeCaptures()
    async with serve(caps.routes) as base:
        rec = LiveRecorder(base, "chat-1", encode=wav_encode)
        rec.feed_model(tone(RATE, 0.1, 900))          # before the call connects: not recorded
        await asyncio.wait_for(rec.close("hung up"), 3)
        assert caps.calls == [] and rec.capture_id is None

        clock = Clock()
        rec = LiveRecorder(base, "chat-1", clock=clock, wall=lambda: 1797000000.0, encode=wav_encode)
        clock.t += 5.0                                 # set up long before the audio flows
        rec.begin()
        rec.begin()                                    # idempotent
        await until(lambda: rec.capture_id is not None)
        assert rec.t_ms() == 0
        clock.t += 0.02
        rec.feed_user(tone(RATE, 0.02, 300))
        await rec.close("hung up")
    assert [c["action"] for c in caps.calls].count("create") == 1
    assert {"ended": {"t_ms": 20, "reason": "hung up"}} in caps.notes


# ── camera off: the agent sees no frame taken before it ───────────────

def test_assembler_forget_drops_the_frame_in_progress_and_late_pieces():
    asm = live_frames.FrameAssembler()
    a = live_frames.split_frame(4, JPEG, piece=20000)
    for m in a[:-1]:
        assert asm.feed(m) is None
    asm.forget()                                   # camera off while frame 4 was arriving
    assert asm.feed(a[-1]) is None                 # its last piece completes nothing
    assert all(asm.feed(m) is None for m in live_frames.split_frame(3, JPEG))   # nor an older one
    assert asm.abandoned == 1
    later = [f for f in (asm.feed(m) for m in live_frames.split_frame(5, JPEG)) if f]
    assert len(later) == 1 and later[0].id == 5    # the camera back on: newer frames assemble


@pytest.mark.asyncio
async def test_camera_off_forgets_recent_frames_so_ask_agent_carries_none():
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with recorded_call(server, proxy=proxy) as (session, track, rec, caps, sent, peer):
        for fid in range(3):
            for m in live_frames.split_frame(fid, JPEG):
                session.on_frame_message(m)
            await until(lambda: not session._frame_inflight)  # noqa: SLF001
        # Through the data channel, the way the client says it.
        import dispatch_listener
        peer.live_session = session
        dispatch_listener._handle_inbound(peer, json.dumps({"type": "live-camera-off"}))  # noqa: SLF001
        assert session.frames_forgotten == 3
        await server.call_function("ask_agent", {"request": "What do you see?"})
        await asyncio.wait_for(proxy.posted.wait(), 3)
        assert "attachments" not in proxy.posts[0]
        await proxy.agent_replies("Nothing now.")
        await until(lambda: server.sent("response.create"))
    # The recording keeps what it recorded; only the agent's view is cleared.
    assert len(caps.frames) == 3
    counters = [n["counters"] for n in caps.notes if "counters" in n and "frames_forwarded" in n["counters"]][0]
    assert counters["frames_forgotten_camera_off"] == 3


def test_forgetting_the_servers_frames_is_one_hook_in_the_protocol_module():
    # The OpenAI protocol has no such message; a server that advertises
    # frames_clear (Sage) has one. The session sends whatever this returns.
    assert proto.frames_forget() is None
    assert proto.frames_forget(proto.ServerExtensions(["frames_clear"])) == {"type": "sage.frames.clear"}


@pytest.mark.asyncio
async def test_live_save_modes(monkeypatch):
    monkeypatch.setattr(live_recording, "TEXT_HEARTBEAT_S", 0.05)
    caps = FakeCaptures()
    async with serve(caps.routes) as base:
        assert live_voice.make_recorder(LiveConfig.from_env({}, save="off"), base, "chat") is None
        assert not caps.created
        assert LiveConfig.from_env({}).save == "text"
        full = live_voice.make_recorder(LiveConfig.from_env({}, save="full"), base, "chat")
        assert full is not None and not full.text_only
        rec = live_voice.make_recorder(LiveConfig.from_env({}, save="text"), base, "chat")
        rec.start()
        rec.feed_user(tone(RATE, 0.1, 300))
        rec.feed_model(tone(RATE, 0.1, 900))
        assert not rec.add_frame(JPEG)
        rec.add_line(role="user", item_id="u", text="Hello")
        await until(lambda: bool(caps.notes))
        assert "frames_lost_upload" in caps.notes[0]["counters"]
        await rec.close()
    assert caps.created[0]["text_only"]
    assert [line["text"] for line in caps.lines] == ["Hello"]
    assert not caps.segments and not caps.frames


@pytest.mark.asyncio
async def test_throttled_lifecycle_and_segment_conflicts(monkeypatch):
    rec = LiveRecorder("http://test", "chat")
    monkeypatch.setattr(live_recording, "LIFECYCLE_RETRY_BASE_S", 0)
    replies = iter([(429, None), (200, {}), (409, {"code": "sha_mismatch"}),
                    (409, {"error": "sha256 mismatch"})])

    async def request(*args, **kwargs):
        return next(replies)

    monkeypatch.setattr(rec, "_request", request)
    assert await rec._lifecycle("/stop", {}) == 200
    segment = live_recording._Upload("segment", "/segments/0", b"audio")
    assert await rec._deliver(segment) == "retry"
    assert await rec._deliver(segment) == "terminal: 409"
