"""Two-pass live dictation: the bridge keeps a stream peer's audio and transcribes it in one pass on finish."""
import asyncio
import struct
import types

import dictation_final


def _peer(mode="stream"):
    return types.SimpleNamespace(mode=mode, extra={}, peer_id="p1")


def test_only_stream_peers_keep_audio_and_it_is_capped():
    call = _peer("talk")
    dictation_final.append(call, b"\x01\x00" * 10)
    assert "dictation_pcm" not in call.extra
    meeting = _peer()
    meeting.extra["captions_only"] = True
    dictation_final.append(meeting, b"audio")
    assert "dictation_pcm" not in meeting.extra
    peer = _peer()
    dictation_final.append(peer, b"\x01\x00" * 10)
    assert len(peer.extra["dictation_pcm"]) == 20
    dictation_final.append(peer, b"\x00" * (dictation_final._MAX_BYTES + 100))
    assert len(peer.extra["dictation_pcm"]) == dictation_final._MAX_BYTES


def test_wav_header_describes_16k_mono_16bit():
    data = dictation_final.wav(b"\x00\x00" * 160)
    assert data[:4] == b"RIFF" and data[8:12] == b"WAVE"
    channels, rate = struct.unpack("<HI", data[22:28])
    assert (channels, rate) == (1, 16000)
    assert struct.unpack("<I", data[40:44])[0] == 320


def test_finish_transcribes_once_and_releases_the_audio():
    peer = _peer()
    dictation_final.append(peer, b"\x01\x00" * 1600)
    seen = {}

    class FakeSTT:
        async def transcribe(self, audio, mime):
            seen["mime"], seen["bytes"] = mime, len(audio)
            return "Send it to Alex and the redacted thread."

    peer.extra["stt_provider"] = FakeSTT()
    sent = []
    asyncio.run(dictation_final.finish(peer, "d1", lambda p, msg: sent.append(msg)))
    assert sent == [{"type": "dictation-final", "id": "d1", "text": "Send it to Alex and the redacted thread."}]
    assert seen["mime"] == "audio/wav" and seen["bytes"] == 44 + 3200
    assert dictation_final.take(peer) == b""


def test_finish_reports_errors_instead_of_text():
    peer = _peer()
    dictation_final.append(peer, b"\x01\x00" * 10)

    class Broken:
        async def transcribe(self, audio, mime):
            raise RuntimeError("deepgram down")

    peer.extra["stt_provider"] = Broken()
    sent = []
    asyncio.run(dictation_final.finish(peer, "d2", lambda p, msg: sent.append(msg)))
    assert sent[0]["error"] == "deepgram down" and "text" not in sent[0]
