"""ElevenLabs and OpenAI speech adapters against local fakes that replay
the documented wire formats: happy path, auth failure, rate limit, a
stream that breaks half way, empty audio. No real service is contacted
and no key may reach a log line or an error message."""

import asyncio
import base64
import json
import logging
import os
import sys

import pytest
from aiohttp import web

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fakes import SECRET, Spec, collect, dominant_hz, pcm_frames, rms, serve, text_iter, tone  # noqa: E402
from providers import CapabilityMissing, ProviderError  # noqa: E402
from providers.elevenlabs import ElevenLabsSTT, ElevenLabsTTS, utterances_from_words  # noqa: E402
from providers.openai_speech import OpenAISTT, OpenAITTS, PhraseEndpointer  # noqa: E402


@pytest.fixture(autouse=True)
def _keys(monkeypatch):
    monkeypatch.setenv("ELEVENLABS_API_KEY", SECRET)
    monkeypatch.setenv("PARLEY_OPENAI_SPEECH_KEY", SECRET)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)


def _no_secret(caplog, *errors):
    assert SECRET not in caplog.text
    for e in errors:
        assert SECRET not in str(e) and SECRET not in repr(e)


async def _raises(agen_or_coro) -> ProviderError:
    with pytest.raises(ProviderError) as info:
        if hasattr(agen_or_coro, "__aiter__"):
            await collect(agen_or_coro)
        else:
            await agen_or_coro
    return info.value


# ── ElevenLabs text-to-speech ─────────────────────────────────────────

def _eleven_tts_app(seen, *, status=200, body=b"", cut_after=None, echo_key=False):
    async def handler(request: web.Request):
        seen.append({
            "path": request.path, "query": dict(request.query),
            "key": request.headers.get("xi-api-key"), "json": await request.json(),
        })
        if status != 200:
            detail = {"detail": {"status": "error", "message": f"refused {request.headers.get('xi-api-key') if echo_key else ''}"}}
            return web.json_response(detail, status=status)
        resp = web.StreamResponse()
        resp.enable_chunked_encoding()
        await resp.prepare(request)
        sent = 0
        for i in range(0, len(body), 1001):  # odd-sized chunks split samples
            await resp.write(body[i:i + 1001])
            sent += 1001
            if cut_after is not None and sent >= cut_after:
                request.transport.close()
                return resp
        await resp.write_eof()
        return resp

    def routes(app):
        app.router.add_post("/v1/text-to-speech/{voice}/stream", handler)
    return routes


@pytest.mark.asyncio
async def test_elevenlabs_tts_streams_16k_pcm_per_sentence(caplog):
    caplog.set_level(logging.DEBUG)
    seen = []
    audio = tone(16000, 0.5)
    async with serve(_eleven_tts_app(seen, body=audio)) as base:
        tts = ElevenLabsTTS(Spec("elevenlabs", base_url=base, voice="VoiceABC123"))
        out = b"".join(await collect(tts.synth(text_iter("Hello there. ", "Second sentence."))))
        await tts.aclose()
    assert out == audio + audio  # passed through untouched, one request per sentence
    assert [s["json"]["text"] for s in seen] == ["Hello there.", "Second sentence."]
    first = seen[0]
    assert first["path"] == "/v1/text-to-speech/VoiceABC123/stream"
    assert first["query"] == {"output_format": "pcm_16000"}
    assert first["key"] == SECRET
    assert first["json"]["model_id"] == "eleven_flash_v2_5"
    _no_secret(caplog)


@pytest.mark.asyncio
async def test_elevenlabs_tts_ignores_a_deepgram_voice_from_the_picker():
    seen = []
    async with serve(_eleven_tts_app(seen, body=tone(16000, 0.02))) as base:
        tts = ElevenLabsTTS(Spec("elevenlabs", base_url=base, voice="aura-2-thalia-en"))
        await collect(tts.synth(text_iter("Hi.")))
        await tts.aclose()
    assert seen[0]["path"] == "/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb/stream"


@pytest.mark.asyncio
@pytest.mark.parametrize("status,kind", [(401, "auth"), (429, "rate_limit"), (500, "unavailable")])
async def test_elevenlabs_tts_refusals_are_typed_and_keyless(caplog, status, kind):
    caplog.set_level(logging.DEBUG)
    async with serve(_eleven_tts_app([], status=status, echo_key=True)) as base:
        tts = ElevenLabsTTS(Spec("elevenlabs", base_url=base))
        err = await _raises(tts.synth(text_iter("Hello.")))
        await tts.aclose()
    assert (err.kind, err.status) == (kind, status)
    _no_secret(caplog, err)


@pytest.mark.asyncio
async def test_elevenlabs_tts_mid_stream_disconnect_keeps_what_arrived(caplog):
    caplog.set_level(logging.DEBUG)
    got = []
    async with serve(_eleven_tts_app([], body=tone(16000, 1.0), cut_after=4000)) as base:
        tts = ElevenLabsTTS(Spec("elevenlabs", base_url=base))
        with pytest.raises(ProviderError) as info:
            async for chunk in tts.synth(text_iter("Hello.")):
                got.append(chunk)
        await tts.aclose()
    assert info.value.kind == "unavailable"
    assert 0 < len(b"".join(got)) < 32000
    _no_secret(caplog, info.value)


@pytest.mark.asyncio
async def test_elevenlabs_tts_empty_audio_and_missing_key(monkeypatch):
    async with serve(_eleven_tts_app([], body=b"")) as base:
        tts = ElevenLabsTTS(Spec("elevenlabs", base_url=base))
        assert await collect(tts.synth(text_iter("Hello."))) == []
        await tts.aclose()
    monkeypatch.delenv("ELEVENLABS_API_KEY")
    err = await _raises(ElevenLabsTTS(Spec("elevenlabs")).synth(text_iter("Hello.")))
    assert err.kind == "auth"


# ── ElevenLabs speech-to-text: recorded ───────────────────────────────

_SCRIBE_WORDS = [
    {"text": "Hello", "type": "word", "start": 0.0, "end": 0.4, "speaker_id": "speaker_1"},
    {"text": " ", "type": "spacing", "start": 0.4, "end": 0.5, "speaker_id": "speaker_1"},
    {"text": "there.", "type": "word", "start": 0.5, "end": 0.9, "speaker_id": "speaker_1"},
    {"text": "(laughter)", "type": "audio_event", "start": 0.9, "end": 1.2, "speaker_id": "speaker_1"},
    {"text": "Hi!", "type": "word", "start": 1.3, "end": 1.6, "speaker_id": "speaker_2"},
    {"text": "Later", "type": "word", "start": 9.0, "end": 9.4, "speaker_id": "speaker_2"},
    {"text": "on.", "type": "word", "start": 9.5, "end": 9.8, "speaker_id": "speaker_2"},
]


def _eleven_batch_app(seen, *, status=200, payload=None):
    async def handler(request: web.Request):
        form = await request.post()
        seen.append({
            "key": request.headers.get("xi-api-key"),
            "fields": {k: (v if isinstance(v, str) else (v.filename, v.content_type, v.file.read())) for k, v in form.items()},
            "keyterms": form.getall("keyterms", []),
        })
        if status != 200:
            return web.json_response({"detail": {"message": "no"}}, status=status)
        return web.json_response(payload)

    def routes(app):
        app.router.add_post("/v1/speech-to-text", handler)
    return routes


@pytest.mark.asyncio
async def test_elevenlabs_batch_transcribe_and_diarize(caplog):
    caplog.set_level(logging.DEBUG)
    seen = []
    payload = {"language_code": "en", "language_probability": 0.98, "text": "Hello  there.\nHi!", "words": _SCRIBE_WORDS}
    async with serve(_eleven_batch_app(seen, payload=payload)) as base:
        stt = ElevenLabsSTT(Spec("elevenlabs", base_url=base, language="en-US", keyterms=["Parley", "bad<term>", "x" * 51]))
        assert await stt.transcribe(b"RIFFfake", "audio/wav") == "Hello there. Hi!"
        utterances = await stt.transcribe_diarized(b"m4a-bytes", "audio/mp4")
        assert await stt.transcribe(b"", "audio/wav") == ""  # no request for nothing
    assert len(seen) == 2
    plain, diarized = seen
    assert plain["key"] == SECRET
    assert plain["fields"]["model_id"] == "scribe_v2"
    assert plain["fields"]["language_code"] == "en"
    assert plain["fields"]["file"] == ("audio.wav", "audio/wav", b"RIFFfake")
    assert plain["keyterms"] == ["Parley"]  # the two the service would reject are dropped
    assert "diarize" not in plain["fields"]
    assert diarized["fields"]["diarize"] == "true"
    assert diarized["fields"]["file"][0] == "audio.m4a"
    assert utterances == [
        {"speaker": 0, "start": 0.0, "text": "Hello there."},
        {"speaker": 1, "start": 1.3, "text": "Hi!"},
        {"speaker": 1, "start": 9.0, "text": "Later on."},  # a long pause starts a new line
    ]
    _no_secret(caplog)


@pytest.mark.asyncio
@pytest.mark.parametrize("status,kind", [(401, "auth"), (429, "rate_limit")])
async def test_elevenlabs_batch_refusals(caplog, status, kind):
    caplog.set_level(logging.DEBUG)
    async with serve(_eleven_batch_app([], status=status)) as base:
        err = await _raises(ElevenLabsSTT(Spec("elevenlabs", base_url=base)).transcribe(b"x", "audio/webm"))
    assert (err.kind, err.status) == (kind, status)
    _no_secret(caplog, err)


def test_scribe_words_without_speakers_make_one_speaker():
    words = [{"text": "One", "start": 0, "end": 0.2}, {"text": "two.", "start": 0.3, "end": 0.5}]
    assert utterances_from_words(words) == [{"speaker": 0, "start": 0.0, "text": "One two."}]


# ── ElevenLabs speech-to-text: live ───────────────────────────────────

def _eleven_realtime_app(seen, script):
    """*script(ws, received)* drives the server side after the handshake."""
    async def handler(request: web.Request):
        seen["key"] = request.headers.get("xi-api-key")
        seen["query"] = dict(request.query)
        if seen.get("refuse"):
            return web.Response(status=seen["refuse"])
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        await ws.send_json({"message_type": "session_started", "session_id": "s1", "config": {}})
        await script(ws, seen.setdefault("chunks", []))
        return ws

    def routes(app):
        app.router.add_get("/v1/speech-to-text/realtime", handler)
    return routes


@pytest.mark.asyncio
async def test_elevenlabs_live_interims_finals_and_audio(caplog):
    caplog.set_level(logging.DEBUG)
    seen = {}
    audio = tone(16000, 0.2)

    async def script(ws, chunks):
        async for msg in ws:
            chunks.append(json.loads(msg.data))
            if len(chunks) == 3:
                await ws.send_json({"message_type": "partial_transcript", "text": "hello"})
                await ws.send_json({"message_type": "partial_transcript", "text": "hello  world"})
                await ws.send_json({"message_type": "commit_throttled", "error": "slow down"})
                await ws.send_json({"message_type": "committed_transcript", "text": "Hello world."})
            if chunks[-1]["commit"]:
                await ws.send_json({"message_type": "committed_transcript", "text": ""})

    async with serve(_eleven_realtime_app(seen, script)) as base:
        stt = ElevenLabsSTT(Spec("elevenlabs", base_url=base, endpointing=1000, keyterms=["Parley"]))
        got = await collect(stt.stream(pcm_frames(audio)))
        await stt.aclose()
    assert [(t.text, t.is_final) for t in got] == [
        ("hello", False), ("hello world", False), ("Hello world.", True), ("", True),
    ]
    assert seen["key"] == SECRET
    assert seen["query"] == {
        "model_id": "scribe_v2_realtime", "audio_format": "pcm_16000", "commit_strategy": "vad",
        "vad_silence_threshold_secs": "1.00", "keyterms": "Parley",
    }
    chunks = seen["chunks"]
    assert all(c["message_type"] == "input_audio_chunk" and c["sample_rate"] == 16000 for c in chunks)
    sent = b"".join(base64.b64decode(c["audio_base_64"]) for c in chunks if not c["commit"])
    assert sent == audio
    assert chunks[-1]["commit"] is True and [c["commit"] for c in chunks[:-1]] == [False] * (len(chunks) - 1)
    _no_secret(caplog)


@pytest.mark.asyncio
async def test_elevenlabs_live_failures(caplog):
    caplog.set_level(logging.DEBUG)

    async def auth_error(ws, _chunks):
        await ws.send_json({"message_type": "auth_error", "error": f"bad key {SECRET}"})
        await asyncio.sleep(1)

    async def quota(ws, _chunks):
        await ws.send_json({"message_type": "quota_exceeded", "error": "out of credit"})
        await asyncio.sleep(1)

    async def hangup(ws, _chunks):
        await ws.receive()
        await ws.close()

    async def endless():
        while True:
            yield bytes(640)
            await asyncio.sleep(0.02)

    for script, kind in ((auth_error, "auth"), (quota, "rate_limit"), (hangup, "unavailable")):
        async with serve(_eleven_realtime_app({}, script)) as base:
            stt = ElevenLabsSTT(Spec("elevenlabs", base_url=base))
            err = await _raises(stt.stream(endless()))
            await stt.aclose()
        assert err.kind == kind and err.provider == "elevenlabs"
        _no_secret(caplog, err)

    async with serve(_eleven_realtime_app({"refuse": 401}, hangup)) as base:
        err = await _raises(ElevenLabsSTT(Spec("elevenlabs", base_url=base)).stream(endless()))
    assert (err.kind, err.status) == ("auth", 401)
    _no_secret(caplog, err)


# ── OpenAI text-to-speech ─────────────────────────────────────────────

def _openai_tts_app(seen, *, status=200, body=b"", cut_after=None):
    async def handler(request: web.Request):
        seen.append({"auth": request.headers.get("Authorization"), "json": await request.json()})
        if status != 200:
            return web.json_response(
                {"error": {"message": f"Incorrect API key provided: {SECRET}", "type": "invalid_request_error", "code": "invalid_api_key", "param": None}},
                status=status,
            )
        resp = web.StreamResponse(headers={"Content-Type": "application/octet-stream"})
        resp.enable_chunked_encoding()
        await resp.prepare(request)
        sent = 0
        for i in range(0, len(body), 1001):
            await resp.write(body[i:i + 1001])
            sent += 1001
            if cut_after is not None and sent >= cut_after:
                request.transport.close()
                return resp
        await resp.write_eof()
        return resp

    def routes(app):
        app.router.add_post("/v1/audio/speech", handler)
    return routes


@pytest.mark.asyncio
async def test_openai_tts_resamples_24k_to_the_bridge_rate(caplog):
    caplog.set_level(logging.DEBUG)
    seen = []
    async with serve(_openai_tts_app(seen, body=tone(24000, 1.0, freq=440.0))) as base:
        tts = OpenAITTS(Spec("openai", base_url=base, voice="cedar"))
        out = b"".join(await collect(tts.synth(text_iter("Hello there."))))
        await tts.aclose()
    assert seen[0]["auth"] == f"Bearer {SECRET}"
    assert seen[0]["json"] == {
        "model": "gpt-4o-mini-tts", "input": "Hello there.", "voice": "cedar", "response_format": "pcm",
    }
    samples = len(out) // 2
    assert abs(samples - 16000) <= 160          # one second in, one second out
    assert abs(dominant_hz(out, 16000) - 440.0) <= 2.0
    assert abs(rms(out) - 10000 / 2 ** 0.5) < 400  # level preserved
    _no_secret(caplog)


@pytest.mark.asyncio
@pytest.mark.parametrize("status,kind", [(401, "auth"), (429, "rate_limit")])
async def test_openai_tts_refusals_redact_an_echoed_key(caplog, status, kind):
    caplog.set_level(logging.DEBUG)
    async with serve(_openai_tts_app([], status=status)) as base:
        tts = OpenAITTS(Spec("openai", base_url=base))
        err = await _raises(tts.synth(text_iter("Hello.")))
        await tts.aclose()
    assert (err.kind, err.status) == (kind, status)
    assert "Incorrect API key provided" in str(err)
    _no_secret(caplog, err)


@pytest.mark.asyncio
async def test_openai_tts_disconnect_and_empty_audio(caplog):
    caplog.set_level(logging.DEBUG)
    async with serve(_openai_tts_app([], body=tone(24000, 1.0), cut_after=6000)) as base:
        tts = OpenAITTS(Spec("openai", base_url=base))
        err = await _raises(tts.synth(text_iter("Hello.")))
        await tts.aclose()
    assert err.kind == "unavailable"
    async with serve(_openai_tts_app([], body=b"")) as base:
        tts = OpenAITTS(Spec("openai", base_url=base))
        assert b"".join(await collect(tts.synth(text_iter("Hello.")))) == b""
        await tts.aclose()
    _no_secret(caplog, err)


def test_openai_key_falls_back_to_the_general_one(monkeypatch):
    monkeypatch.delenv("PARLEY_OPENAI_SPEECH_KEY")
    monkeypatch.setenv("OPENAI_API_KEY", "general-key")
    assert OpenAITTS(Spec("openai"))._key == "general-key"
    monkeypatch.setenv("PARLEY_OPENAI_SPEECH_KEY", "speech-key")
    assert OpenAISTT(Spec("openai"))._key == "speech-key"


# ── OpenAI speech-to-text: recorded ───────────────────────────────────

def _openai_batch_app(seen, *, status=200):
    async def handler(request: web.Request):
        form = await request.post()
        seen.append({
            "auth": request.headers.get("Authorization"),
            "model": form.get("model"), "response_format": form.get("response_format"),
            "languages": form.getall("languages[]", []), "keywords": form.getall("keywords[]", []),
            "language": form.get("language"), "prompt": form.get("prompt"),
            "file": (form["file"].filename, form["file"].file.read()),
        })
        if status != 200:
            return web.json_response({"error": {"message": "Rate limit reached", "type": "requests", "code": "rate_limit_exceeded"}}, status=status)
        return web.json_response({"text": "Bonjour,\n pouvez-vous m'entendre ?", "languages": [{"code": "fr"}], "usage": {}})

    def routes(app):
        app.router.add_post("/v1/audio/transcriptions", handler)
    return routes


@pytest.mark.asyncio
async def test_openai_batch_transcribe(caplog):
    caplog.set_level(logging.DEBUG)
    seen = []
    async with serve(_openai_batch_app(seen)) as base:
        stt = OpenAISTT(Spec("openai", base_url=base, language="fr-FR", keyterms=["Parley", "Hermes"]))
        assert await stt.transcribe(b"webm-bytes", "audio/webm;codecs=opus") == "Bonjour, pouvez-vous m'entendre ?"
        legacy = OpenAISTT(Spec("openai", base_url=base, model="whisper-1", language="fr", keyterms=["Parley"]))
        await legacy.transcribe(b"wav", "audio/wav")
        assert await stt.transcribe(b"", "audio/webm") == ""
    current, old = seen
    assert current["auth"] == f"Bearer {SECRET}"
    assert (current["model"], current["response_format"]) == ("gpt-transcribe", "json")
    assert current["languages"] == ["fr"] and current["keywords"] == ["Parley", "Hermes"]
    assert current["file"] == ("audio.webm", b"webm-bytes")
    assert (old["model"], old["language"], old["prompt"], old["languages"]) == ("whisper-1", "fr", "Parley", [])
    _no_secret(caplog)


@pytest.mark.asyncio
async def test_openai_batch_limits_and_refusals(caplog):
    caplog.set_level(logging.DEBUG)
    seen = []
    async with serve(_openai_batch_app(seen, status=429)) as base:
        stt = OpenAISTT(Spec("openai", base_url=base))
        err = await _raises(stt.transcribe(b"x", "audio/webm"))
        assert (err.kind, err.status) == ("rate_limit", 429)
        too_big = await _raises(stt.transcribe(bytes(25 * 1024 * 1024 + 1), "audio/webm"))
        assert too_big.kind == "bad_request" and len(seen) == 1  # refused before upload
        with pytest.raises(CapabilityMissing):
            await stt.transcribe_diarized(b"x", "audio/mp4")
    _no_secret(caplog, err)


# ── OpenAI speech-to-text: live ───────────────────────────────────────

def _openai_realtime_app(seen, script):
    async def handler(request: web.Request):
        seen["auth"] = request.headers.get("Authorization")
        seen["query"] = dict(request.query)
        seen["beta"] = request.headers.get("OpenAI-Beta")
        if seen.get("refuse"):
            return web.Response(status=seen["refuse"])
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        await ws.send_json({"type": "session.created", "event_id": "e0", "session": {"type": "transcription"}})
        await script(ws, seen.setdefault("events", []))
        return ws

    def routes(app):
        app.router.add_get("/v1/realtime", handler)
    return routes


@pytest.mark.asyncio
async def test_openai_live_session_audio_commit_and_transcripts(caplog):
    caplog.set_level(logging.DEBUG)
    seen = {}
    # 0.4 s of voice, then quiet: the bridge closes the phrase itself.
    audio = tone(16000, 0.4, freq=300.0) + bytes(16000 * 2)

    async def script(ws, events):
        async for msg in ws:
            ev = json.loads(msg.data)
            events.append(ev)
            if ev["type"] == "input_audio_buffer.commit":
                await ws.send_json({"type": "input_audio_buffer.committed", "item_id": "item_1"})
                for delta in ("Hello,", " how are", " you?"):
                    await ws.send_json({
                        "type": "conversation.item.input_audio_transcription.delta",
                        "item_id": "item_1", "content_index": 0, "delta": delta,
                    })
                await ws.send_json({
                    "type": "conversation.item.input_audio_transcription.completed",
                    "item_id": "item_1", "content_index": 0, "transcript": "Hello, how are you?",
                })

    async with serve(_openai_realtime_app(seen, script)) as base:
        stt = OpenAISTT(Spec("openai", base_url=base, language="en-US", keyterms=["Parley"]))
        got = await collect(stt.stream(pcm_frames(audio)))
        await stt.aclose()
    assert [(t.text, t.is_final) for t in got] == [
        ("Hello,", False), ("Hello, how are", False), ("Hello, how are you?", False),
        ("Hello, how are you?", True), ("", True),
    ]
    assert seen["auth"] == f"Bearer {SECRET}" and seen["query"] == {"intent": "transcription"}
    assert seen["beta"] is None
    events = seen["events"]
    assert events[0] == {"type": "session.update", "session": {"type": "transcription", "audio": {"input": {
        "format": {"type": "audio/pcm", "rate": 24000},
        "transcription": {"model": "gpt-live-transcribe", "languages": ["en"], "keywords": ["Parley"]},
        "turn_detection": None,
    }}}}
    commits = [i for i, e in enumerate(events) if e["type"] == "input_audio_buffer.commit"]
    assert len(commits) == 1
    sent = b"".join(base64.b64decode(e["audio"]) for e in events if e["type"] == "input_audio_buffer.append")
    assert abs(len(sent) // 2 - 24000 * 1.4) <= 240  # 1.4 s at 16 kHz in, 24 kHz on the wire
    voiced = sent[: 24000 * 2 * 4 // 10]
    assert abs(dominant_hz(voiced, 24000) - 300.0) <= 5.0
    _no_secret(caplog)


@pytest.mark.asyncio
async def test_openai_live_failures(caplog):
    caplog.set_level(logging.DEBUG)

    async def auth(ws, _events):
        await ws.send_json({"type": "error", "error": {"type": "invalid_request_error", "code": "invalid_api_key", "message": f"Incorrect API key provided: {SECRET}", "param": None}})
        await asyncio.sleep(1)

    async def hangup(ws, _events):
        await ws.receive()
        await ws.close()

    async def endless():
        while True:
            yield bytes(640)
            await asyncio.sleep(0.02)

    for script, kind in ((auth, "auth"), (hangup, "unavailable")):
        async with serve(_openai_realtime_app({}, script)) as base:
            stt = OpenAISTT(Spec("openai", base_url=base))
            err = await _raises(stt.stream(endless()))
            await stt.aclose()
        assert err.kind == kind and err.provider == "openai"
        _no_secret(caplog, err)

    async with serve(_openai_realtime_app({"refuse": 429}, hangup)) as base:
        err = await _raises(OpenAISTT(Spec("openai", base_url=base)).stream(endless()))
    assert (err.kind, err.status) == ("rate_limit", 429)
    _no_secret(caplog, err)


def test_phrase_endpointer_needs_voice_before_it_closes_a_phrase():
    ep = PhraseEndpointer(silence_ms=100)
    quiet, loud = bytes(640), tone(16000, 0.02, freq=300.0)
    assert not any(ep.feed(quiet) for _ in range(50))      # silence alone never commits
    assert not any(ep.feed(loud) for _ in range(10))
    assert [ep.feed(quiet) for _ in range(6)] == [False, False, False, False, True, False]
