"""What each provider says it can do, the catalogue a setup screen reads
(GET /v1/providers), and the refusals a missing capability produces."""

import json
import logging
import os
import sys

import aiohttp
import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fakes import SECRET, dominant_hz, serve, tone  # noqa: E402

import signaling  # noqa: E402
from catalogue import LIVE_USAGE, build_catalogue, stt_caveats  # noqa: E402
from config import ProviderSpec, VoiceConfig, voice_config_from_env  # noqa: E402
from pcm import PcmResampler, resample_pcm  # noqa: E402
from providers import (  # noqa: E402
    acceptable_voice, supported_keyterms,
    CapabilityMissing, get_stt_provider, get_tts_provider, register_stt_provider,
    require_stt_capability, stt_capabilities, tts_capabilities,
)
from providers.base import ProviderInfo, install_handshake_log_filter  # noqa: E402

KEY_NAMES = ("DEEPGRAM_API_KEY", "ELEVENLABS_API_KEY", "PARLEY_OPENAI_SPEECH_KEY", "OPENAI_API_KEY")


def test_declared_capabilities():
    assert stt_capabilities("deepgram") == {"live", "interim", "batch", "diarize", "keyterms"}
    assert stt_capabilities("elevenlabs") == {"live", "interim", "batch", "diarize", "keyterms"}
    assert stt_capabilities("openai") == {"live", "interim", "batch", "keyterms"}
    assert stt_capabilities("noop") == {"live"}
    for name in ("deepgram_aura", "elevenlabs", "openai", "fixture"):
        assert tts_capabilities(name) == {"streaming"}
    # A provider registered without a record declares nothing and is not refused.
    register_stt_provider("undeclared-test", lambda spec: None)
    assert stt_capabilities("undeclared-test") is None
    require_stt_capability("undeclared-test", "diarize")
    with pytest.raises(CapabilityMissing) as info:
        require_stt_capability("openai", "diarize")
    assert isinstance(info.value, NotImplementedError)
    assert "openai" in str(info.value) and "diarize" in str(info.value)


def test_new_providers_come_from_the_same_factory():
    assert type(get_stt_provider(ProviderSpec(provider="elevenlabs"))).__name__ == "ElevenLabsSTT"
    assert type(get_stt_provider(ProviderSpec(provider="openai"))).__name__ == "OpenAISTT"
    assert type(get_tts_provider(ProviderSpec(provider="elevenlabs"))).__name__ == "ElevenLabsTTS"
    assert type(get_tts_provider(ProviderSpec(provider="openai"))).__name__ == "OpenAITTS"


def test_env_selection_leaves_deepgram_users_alone():
    default = VoiceConfig.defaults()
    cfg = voice_config_from_env({})
    assert cfg.stt == default.stt and cfg.tts == default.tts
    cfg = voice_config_from_env({
        "PARLEY_AUDIO_STT_PROVIDER": "openai", "PARLEY_AUDIO_STT_LANGUAGE": "de",
        "PARLEY_AUDIO_TTS_PROVIDER": "elevenlabs", "PARLEY_AUDIO_TTS_VOICE": "abc", "PARLEY_AUDIO_TTS_MODEL": "eleven_v4_turbo",
    })
    assert (cfg.stt.provider, cfg.stt.api_key_env, cfg.stt.options) == ("openai", None, {"language": "de"})
    assert (cfg.tts.provider, cfg.tts.options) == ("elevenlabs", {"voice": "abc", "model": "eleven_v4_turbo"})
    # Naming the default explicitly keeps its key variable and defaults.
    cfg = voice_config_from_env({"PARLEY_AUDIO_STT_PROVIDER": "deepgram", "PARLEY_AUDIO_TTS_VOICE": "aura-2-luna-en"})
    assert cfg.stt == default.stt
    assert cfg.tts.api_key_env == "DEEPGRAM_API_KEY" and cfg.tts.options["voice"] == "aura-2-luna-en"
    # The smoke rig's switches still select the test providers.
    cfg = voice_config_from_env({"PARLEY_AUDIO_STT_PROVIDER": "noop", "PARLEY_AUDIO_TTS_PROVIDER": "fixture", "PARLEY_AUDIO_TTS_WAV_PATH": "/x.wav"})
    assert (cfg.stt.provider, cfg.tts.provider, cfg.tts.options) == ("noop", "fixture", {"wav_path": "/x.wav"})


def _check_catalogue_shape(cat):
    assert [s["id"] for s in cat["slots"]] == ["stt", "tts", "live"]
    for slot in cat["slots"]:
        assert isinstance(slot["label"], str) and slot["label"]
        cur = slot["current"]
        assert cur is None or (isinstance(cur["provider"], str) and isinstance(cur["configured"], bool))
        for opt in slot["options"]:
            assert {"id", "label", "description", "kind", "fields", "env", "capabilities", "available"} <= set(opt)
            assert opt["kind"] in ("api-key", "endpoint")
            assert isinstance(opt["available"], bool)
            assert all(isinstance(c, str) for c in opt["capabilities"])
            for f in opt["fields"]:
                assert {"name", "label", "type", "required"} <= set(f)
                assert f["type"] in ("secret", "text", "url")
                assert f["name"] in opt["env"]


def test_catalogue_shape_selection_and_no_secret_values():
    env = {"ELEVENLABS_API_KEY": SECRET, "OPENAI_API_KEY": SECRET + "-other"}
    cfg = voice_config_from_env({"PARLEY_AUDIO_TTS_PROVIDER": "elevenlabs"})
    cat = build_catalogue(cfg, env)
    _check_catalogue_shape(cat)
    stt, tts, _live = cat["slots"]
    assert stt["current"] == {"provider": "deepgram", "configured": False}  # no DEEPGRAM_API_KEY here
    assert tts["current"] == {"provider": "elevenlabs", "configured": True}
    assert [o["id"] for o in stt["options"]] == ["deepgram", "elevenlabs", "openai"]  # test providers are not offered
    assert [o["id"] for o in tts["options"]] == ["deepgram_aura", "elevenlabs", "openai"]
    by_id = {o["id"]: o for o in stt["options"]}
    assert by_id["deepgram"]["configured"] is False and by_id["elevenlabs"]["configured"] is True
    assert by_id["openai"]["configured"] is True  # through the OPENAI_API_KEY fallback
    assert by_id["openai"]["env"][:2] == ["PARLEY_OPENAI_SPEECH_KEY", "OPENAI_API_KEY"]
    assert by_id["openai"]["fields"][0]["name"] == "PARLEY_OPENAI_SPEECH_KEY"
    assert "diarize" in by_id["deepgram"]["capabilities"] and "diarize" not in by_id["openai"]["capabilities"]
    text = json.dumps(cat)
    assert SECRET not in text


async def _with_bridge(monkeypatch, cfg, fn):
    """Serve the bridge's routes for *cfg* and call fn(base_url)."""
    for name in ("_VOICE_CONFIG", "_API_SERVER_REF", "_PROXY_URL", "_BACKEND"):
        monkeypatch.setattr(signaling, name, getattr(signaling, name))

    def routes(app):
        signaling.register_routes(app, voice_config=cfg, proxy_url="http://127.0.0.1:9")
        app.on_startup.clear()  # no registry sweep in a unit test

    async with serve(routes) as base:
        async with aiohttp.ClientSession() as http:
            return await fn(http, base)


@pytest.mark.asyncio
async def test_providers_route_serves_the_catalogue(monkeypatch):
    for name in KEY_NAMES:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("DEEPGRAM_API_KEY", SECRET)

    async def call(http, base):
        async with http.get(f"{base}/v1/providers") as resp:
            return resp.status, await resp.text()

    status, body = await _with_bridge(monkeypatch, VoiceConfig.defaults(), call)
    assert status == 200 and SECRET not in body
    cat = json.loads(body)
    _check_catalogue_shape(cat)
    assert cat["slots"][0]["current"] == {"provider": "deepgram", "configured": True}


@pytest.mark.asyncio
async def test_missing_capabilities_are_refused_with_501(monkeypatch):
    monkeypatch.setenv("PARLEY_OPENAI_SPEECH_KEY", SECRET)
    register_stt_provider("batch-only-test", lambda spec: object(), ProviderInfo(
        id="batch-only-test", label="Batch only", description="", capabilities=frozenset({"batch"}), hidden=True,
    ))

    async def openai_calls(http, base):
        async with http.post(f"{base}/v1/transcribe-diarized", data=b"audio", headers={"Content-Type": "audio/mp4"}) as resp:
            return resp.status, await resp.json()

    status, body = await _with_bridge(monkeypatch, voice_config_from_env({"PARLEY_AUDIO_STT_PROVIDER": "openai"}), openai_calls)
    assert status == 501
    assert body["capability"] == "diarize" and body["provider"] == "openai"
    assert "does not support diarized batch" in body["error"]

    async def batch_only_calls(http, base):
        offer = {"sdp": "v=0", "type": "offer", "mode": "talk"}
        async with http.post(f"{base}/v1/rtc/offer", json=offer) as resp:
            return resp.status, await resp.json()

    status, body = await _with_bridge(monkeypatch, voice_config_from_env({"PARLEY_AUDIO_STT_PROVIDER": "batch-only-test"}), batch_only_calls)
    assert status == 501 and body["error"]["type"] == "capability_missing"
    assert "'live'" in body["error"]["message"]

    async def noop_transcribe(http, base):
        async with http.post(f"{base}/v1/transcribe", data=b"audio", headers={"Content-Type": "audio/webm"}) as resp:
            return resp.status, await resp.json()

    status, body = await _with_bridge(monkeypatch, voice_config_from_env({"PARLEY_AUDIO_STT_PROVIDER": "noop"}), noop_transcribe)
    assert status == 501 and "does not support batch" in body["error"]


def test_handshake_debug_lines_lose_their_secret(caplog):
    install_handshake_log_filter()
    caplog.set_level(logging.DEBUG)
    log = logging.getLogger("websockets.client")
    log.debug("> %s: %s", "Authorization", f"Token {SECRET}")
    log.debug("> %s: %s", "xi-api-key", SECRET)
    log.debug("> %s: %s", "User-Agent", "Python")
    assert SECRET not in caplog.text
    assert "> Authorization: [redacted]" in caplog.text and "> User-Agent: Python" in caplog.text


def test_resampler_keeps_pitch_level_and_duration():
    for src, dst in ((24000, 16000), (16000, 24000), (48000, 24000)):
        pcm = tone(src, 1.0, freq=440.0)
        stream = PcmResampler(src, dst)
        out = b"".join(stream.convert(pcm[i:i + 1001]) for i in range(0, len(pcm), 1001)) + stream.flush()
        assert abs(len(out) // 2 - dst) <= dst // 100
        assert abs(dominant_hz(out, dst) - 440.0) <= 2.0
        assert len(resample_pcm(pcm, src, dst)) == len(out)
    same = PcmResampler(16000, 16000)
    assert same.convert(b"\x01\x02\x03") + same.convert(b"\x04") == b"\x01\x02\x03\x04"  # odd byte carried


def test_caveats_say_what_a_transcriber_cannot_do():
    """A setup screen shows these sentences verbatim; it never interprets
    capability names itself."""
    assert stt_caveats({"live", "interim", "batch", "diarize", "keyterms"}) == []
    assert stt_caveats({"live", "interim", "batch", "keyterms"}) == ["No speaker labels in meeting transcripts."]
    assert stt_caveats({"batch"}) == [
        "Not for calls or dictation: it only transcribes finished recordings.",
        "No speaker labels in meeting transcripts.",
    ]
    assert stt_caveats({"live"}) == [
        "Cannot transcribe recordings (meetings, voice memos).",
        "No speaker labels in meeting transcripts.",
    ]
    slots = {s["id"]: s for s in build_catalogue(VoiceConfig.defaults(), {})["slots"]}
    stt = {o["id"]: o for o in slots["stt"]["options"]}
    assert "caveats" not in stt["deepgram"] and "caveats" not in stt["elevenlabs"]
    assert stt["openai"]["caveats"] == ["No speaker labels in meeting transcripts."]
    assert "No speaker labels" not in stt["openai"]["description"], "said once, as a caveat"
    # Text to speech and live voice have none; an unavailable option gets none either.
    assert all("caveats" not in o for o in slots["tts"]["options"] + slots["live"]["options"])
    # The OpenAI text-to-speech retirement stays a note on that option.
    tts = {o["id"]: o for o in slots["tts"]["options"]}
    assert "2027-01-06" in tts["openai"]["note"]


def test_live_slot_says_how_to_use_it():
    slots = {s["id"]: s for s in build_catalogue(VoiceConfig.defaults(), {})["slots"]}
    assert slots["live"]["usage"] == LIVE_USAGE == "To use it, turn on Live voice in the call menu."
    assert "usage" not in slots["stt"] and "usage" not in slots["tts"]


def test_effective_says_what_speech_can_do_right_now():
    """The one document a client gates its own settings on."""
    none = build_catalogue(VoiceConfig.defaults(), {})["effective"]
    assert none == {"stt": None, "tts": None, "live": {"configured": False}}, "no key: nothing a setting could act on"

    dg = build_catalogue(VoiceConfig.defaults(), {"DEEPGRAM_API_KEY": "k"})["effective"]
    assert dg["stt"] == {"provider": "deepgram", "label": "Deepgram",
                         "capabilities": ["batch", "diarize", "interim", "keyterms", "live"]}
    assert dg["tts"]["provider"] == "deepgram_aura" and dg["tts"]["capabilities"] == ["streaming"]
    assert dg["tts"]["voices"][0] == {"id": "aura-2-thalia-en", "label": "Thalia (F, warm)"} and len(dg["tts"]["voices"]) == 9

    env = {"PARLEY_AUDIO_STT_PROVIDER": "openai", "PARLEY_AUDIO_TTS_PROVIDER": "elevenlabs",
           "PARLEY_OPENAI_SPEECH_KEY": "k", "ELEVENLABS_API_KEY": "k", "PARLEY_LIVE_URL": "ws://x/y"}
    mixed = build_catalogue(voice_config_from_env(env), env)["effective"]
    assert mixed["stt"]["provider"] == "openai" and "diarize" not in mixed["stt"]["capabilities"] and "keyterms" in mixed["stt"]["capabilities"]
    assert mixed["tts"] == {"provider": "elevenlabs", "label": "ElevenLabs", "capabilities": ["streaming"], "voices": None}, \
        "ElevenLabs voice ids are per account: no fixed list"
    assert mixed["live"] == {"configured": True}

    # Selected but without its key: not effective.
    half = {"PARLEY_AUDIO_TTS_PROVIDER": "openai", "DEEPGRAM_API_KEY": "k"}
    eff = build_catalogue(voice_config_from_env(half), half)["effective"]
    assert eff["stt"]["provider"] == "deepgram" and eff["tts"] is None
    # Voices ride the tts options too, for the setup screen.
    tts = {o["id"]: o for o in build_catalogue(VoiceConfig.defaults(), {})["slots"][1]["options"]}
    assert [v["id"] for v in tts["openai"]["voices"]][:2] == ["marin", "cedar"] and "voices" not in tts["elevenlabs"]


def test_key_terms_are_dropped_for_a_provider_without_vocabulary_biasing(caplog):
    caplog.set_level(logging.INFO)
    assert supported_keyterms("deepgram", ["Parley", "Hermes"]) == ["Parley", "Hermes"]
    assert supported_keyterms("openai", ["Parley"]) == ["Parley"]
    assert supported_keyterms("deepgram", []) == []
    # noop declares only `live`: no vocabulary biasing.
    assert supported_keyterms("noop", ["Parley", "Hermes"], "call") == []
    assert supported_keyterms("noop", ["Parley"], "transcribe") == []
    said = [r.getMessage() for r in caplog.records if "key term" in r.getMessage()]
    assert len(said) == 1 and "'noop'" in said[0], f"logged once per provider, never an error: {said}"
    # A provider registered without a record declares nothing and is left alone.
    register_stt_provider("undeclared-kt", lambda spec: None)
    assert supported_keyterms("undeclared-kt", ["x"]) == ["x"]


def test_another_providers_voice_is_ignored_not_an_error(caplog):
    caplog.set_level(logging.INFO)
    assert acceptable_voice("deepgram_aura", "aura-2-luna-en") == "aura-2-luna-en"
    assert acceptable_voice("openai", "cedar") == "cedar"
    # A Deepgram voice arriving for another provider: that provider's default speaks.
    assert acceptable_voice("openai", "aura-2-luna-en") is None
    assert acceptable_voice("elevenlabs", "aura-2-luna-en") is None
    assert acceptable_voice("elevenlabs", "aura-2-luna-en") is None
    assert acceptable_voice("deepgram_aura", "marin") is None
    # A voice nobody declares passes: per-account ids, or a voice newer than the list.
    assert acceptable_voice("elevenlabs", "JBFqnCBsd6RMkjVDRZzb") == "JBFqnCBsd6RMkjVDRZzb"
    assert acceptable_voice("openai", "brand-new-voice") == "brand-new-voice"
    assert acceptable_voice("openai", "") is None and acceptable_voice("openai", None) is None
    said = [r.getMessage() for r in caplog.records if "ignoring voice" in r.getMessage()]
    assert len(said) == 3, f"once per (provider, voice): {said}"
