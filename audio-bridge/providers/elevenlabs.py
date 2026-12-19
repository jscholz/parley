"""
ElevenLabs adapters: text-to-speech (streaming) and speech-to-text
(Scribe: live, batch, speaker-labelled batch).

Written from the documentation as read on 2026-12-19; NOT exercised
against the real service (no account). The tests replay the documented
wire formats from local fakes. Points the pages leave open are marked
UNVERIFIED below.

Key: ``ELEVENLABS_API_KEY`` (header ``xi-api-key``).
    https://elevenlabs.io/docs/api-reference/authentication
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import urllib.parse
from typing import Any, AsyncIterator, Dict, List, Optional

from config import ProviderSpec
from .base import (
    STT_BATCH, STT_DIARIZE, STT_INTERIM, STT_KEYTERMS, STT_LIVE, TTS_STREAMING,
    ProviderError, ProviderField, ProviderInfo, error_kind_for_status,
    normalize_transcript, resolve_api_key, safe_error_text, sentence_chunks,
    upload_filename, ws_connect,
)
from .stt import STTProvider, Transcript, register_stt_provider
from .tts import TTSProvider, register_tts_provider

logger = logging.getLogger(__name__)

KEY_ENV = ("ELEVENLABS_API_KEY",)
BASE_URL_ENV = "PARLEY_ELEVENLABS_BASE_URL"
DEFAULT_BASE_URL = "https://api.elevenlabs.io"

# POST {base}/v1/text-to-speech/{voice_id}/stream — chunked audio body.
#   https://elevenlabs.io/docs/api-reference/text-to-speech/stream
#   https://elevenlabs.io/docs/api-reference/streaming
TTS_STREAM_PATH = "/v1/text-to-speech/{voice_id}/stream"
# output_format=pcm_16000 is in the documented enum and carries no tier
# restriction (only pcm_44100 does). UNVERIFIED: the page does not say
# that pcm_* is headerless 16-bit little-endian mono; that is how the
# bridge reads it.
TTS_OUTPUT_FORMAT = "pcm_16000"
# https://elevenlabs.io/docs/models — a current low-latency model
# ("~100ms"); the endpoint's own default is eleven_multilingual_v2.
DEFAULT_TTS_MODEL = "eleven_flash_v2_5"
# The voice the API reference uses in its examples.
DEFAULT_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb"

# POST {base}/v1/speech-to-text — multipart, one finished recording.
#   https://elevenlabs.io/docs/api-reference/speech-to-text/convert
STT_BATCH_PATH = "/v1/speech-to-text"
# The model the reference's examples use. scribe_v3 is its successor
# (models page); set PARLEY_AUDIO_STT_MODEL to move.
DEFAULT_BATCH_MODEL = "scribe_v2"
# wss://…/v1/speech-to-text/realtime — JSON messages, base64 audio.
#   https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime
STT_REALTIME_PATH = "/v1/speech-to-text/realtime"
DEFAULT_REALTIME_MODEL = "scribe_v2_realtime"
REALTIME_AUDIO_FORMAT = "pcm_16000"
SAMPLE_RATE = 16000

# Realtime server messages that end the stream as an error, by kind.
_REALTIME_ERRORS = {
    "auth_error": "auth",
    "quota_exceeded": "rate_limit",
    "rate_limited": "rate_limit",
    "resource_exhausted": "rate_limit",
    "queue_overflow": "unavailable",
    "session_time_limit_exceeded": "unavailable",
    "transcriber_error": "unavailable",
    "unaccepted_terms": "auth",
    "input_error": "bad_request",
    "invalid_request": "bad_request",
    "chunk_size_exceeded": "bad_request",
    "error": "unavailable",
}
# Reported per commit, not fatal: the stream carries on.
_REALTIME_SOFT_ERRORS = {"commit_throttled", "insufficient_audio_activity"}

# Keyterm limits from the speech-to-text reference.
_KEYTERM_FORBIDDEN = re.compile(r"[<>{}\[\]\\]")
_KEYTERM_MAX = 1000
# A new utterance starts when the speaker changes or a pause this long
# separates two words (the diarized pass renders one line per utterance).
_UTTERANCE_GAP_S = 1.5


def _base_url(spec: ProviderSpec) -> str:
    import os
    return str(spec.options.get("base_url") or os.environ.get(BASE_URL_ENV) or DEFAULT_BASE_URL).rstrip("/")


def _usable_keyterms(terms: Any) -> List[str]:
    out: List[str] = []
    for t in terms or []:
        s = str(t).strip()
        if not s or len(s) > 50 or len(s.split()) > 5 or _KEYTERM_FORBIDDEN.search(s):
            continue
        out.append(s)
        if len(out) >= _KEYTERM_MAX:
            break
    return out


def _language(spec: ProviderSpec) -> Optional[str]:
    lang = str(spec.options.get("language") or "").strip()
    # Scribe takes ISO 639-1/-3; "en-US" style tags lose their region.
    return lang.split("-")[0].lower() or None if lang else None


async def _raise_for_status(resp, key: Optional[str]) -> None:
    if resp.status == 200:
        return
    body = safe_error_text(await resp.text(), key)
    raise ProviderError(
        "elevenlabs", error_kind_for_status(resp.status),
        f"HTTP {resp.status}: {body}", resp.status,
    )


class ElevenLabsTTS(TTSProvider):
    def __init__(self, spec: ProviderSpec) -> None:
        self._key = resolve_api_key(spec, KEY_ENV)
        self._base = _base_url(spec)
        self._model = str(spec.options.get("model") or DEFAULT_TTS_MODEL)
        voice = str(spec.options.get("voice") or "").strip()
        # The client's voice picker lists Deepgram voices; one of those
        # arriving in an offer is not an ElevenLabs voice id.
        if voice.startswith("aura-"):
            logger.info("[elevenlabs-tts] ignoring non-ElevenLabs voice %r", voice)
            voice = ""
        self._voice = voice or DEFAULT_VOICE_ID
        self._language = _language(spec)
        self._session = None

    async def _ensure_session(self):
        if self._session is None:
            import aiohttp  # type: ignore
            self._session = aiohttp.ClientSession()
        return self._session

    def _url(self) -> str:
        path = TTS_STREAM_PATH.format(voice_id=urllib.parse.quote(self._voice, safe=""))
        return f"{self._base}{path}?output_format={TTS_OUTPUT_FORMAT}"

    async def _synth_chunk(self, text: str) -> AsyncIterator[bytes]:
        import aiohttp  # type: ignore

        session = await self._ensure_session()
        body: Dict[str, Any] = {"text": text, "model_id": self._model}
        if self._language:
            body["language_code"] = self._language
        headers = {"xi-api-key": self._key or "", "Content-Type": "application/json"}
        received = 0
        try:
            async with session.post(self._url(), json=body, headers=headers) as resp:
                await _raise_for_status(resp, self._key)
                async for chunk in resp.content.iter_chunked(4096):
                    if chunk:
                        received += len(chunk)
                        yield chunk
        except ProviderError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError) as e:
            raise ProviderError(
                "elevenlabs", "unavailable",
                f"speech stream broke after {received} bytes: {type(e).__name__}",
            ) from None
        if not received:
            logger.warning("[elevenlabs-tts] 200 with no audio for %d chars", len(text))

    async def synth(self, text_iter: AsyncIterator[str]) -> AsyncIterator[bytes]:
        if not self._key:
            raise ProviderError("elevenlabs", "auth", "no API key (set ELEVENLABS_API_KEY)")
        async for sentence in sentence_chunks(text_iter):
            async for pcm in self._synth_chunk(sentence):
                yield pcm

    async def aclose(self) -> None:
        if self._session is not None:
            try:
                await self._session.close()
            except Exception:  # pragma: no cover
                pass
            self._session = None


class ElevenLabsSTT(STTProvider):
    def __init__(self, spec: ProviderSpec) -> None:
        self._key = resolve_api_key(spec, KEY_ENV)
        self._base = _base_url(spec)
        model = str(spec.options.get("model") or "").strip()
        # One configured model can only name one of the two endpoints.
        realtime = "realtime" in model or model.endswith("_live")
        self._realtime_model = model if model and realtime else DEFAULT_REALTIME_MODEL
        self._batch_model = model if model and not realtime else DEFAULT_BATCH_MODEL
        self._language = _language(spec)
        self._keyterms = _usable_keyterms(spec.options.get("keyterms"))
        self._endpointing_ms = spec.options.get("endpointing")
        self._ws = None
        self._closed = False
        self.last_diarizer: Optional[str] = None
        # Same liveness fields stt_bridge's stall diagnostics read on Deepgram.
        self.last_message_mono: Optional[float] = None
        self.messages_seen = 0

    def _require_key(self) -> str:
        if not self._key:
            raise ProviderError("elevenlabs", "auth", "no API key (set ELEVENLABS_API_KEY)")
        return self._key

    # ── live ──────────────────────────────────────────────────────────

    def _realtime_url(self) -> str:
        params = [
            ("model_id", self._realtime_model),
            ("audio_format", REALTIME_AUDIO_FORMAT),
            # The service closes each phrase on its own voice-activity
            # detection; the default strategy ("manual") would never
            # commit without a client-side endpointer.
            ("commit_strategy", "vad"),
        ]
        if self._language:
            params.append(("language_code", self._language))
        if self._endpointing_ms:
            params.append(("vad_silence_threshold_secs", f"{int(self._endpointing_ms) / 1000:.2f}"))
        # UNVERIFIED: the reference types `keyterms` as an array query
        # parameter without showing its encoding; repeated keys it is.
        params.extend(("keyterms", t) for t in self._keyterms)
        ws_base = re.sub(r"^http", "ws", self._base)
        return f"{ws_base}{STT_REALTIME_PATH}?{urllib.parse.urlencode(params)}"

    async def stream(self, pcm_iter: AsyncIterator[bytes]) -> AsyncIterator[Transcript]:
        import time

        key = self._require_key()
        self._closed = False
        self.last_message_mono = None
        self.messages_seen = 0
        logger.info(
            "[elevenlabs-stt] opening %s model=%s lang=%s keyterms=%d",
            STT_REALTIME_PATH, self._realtime_model, self._language or "auto", len(self._keyterms),
        )
        try:
            ws = await ws_connect(self._realtime_url(), {"xi-api-key": key}, max_size=2**20)
        except ProviderError as e:
            raise ProviderError("elevenlabs", e.kind, str(e).split(": ", 1)[-1], e.status) from None
        self._ws = ws
        ended = asyncio.Event()

        def _chunk(pcm: bytes, commit: bool) -> str:
            return json.dumps({
                "message_type": "input_audio_chunk",
                "audio_base_64": base64.b64encode(pcm).decode("ascii"),
                "commit": commit,
                "sample_rate": SAMPLE_RATE,
            })

        async def _pump() -> None:
            try:
                async for pcm in pcm_iter:
                    if self._closed:
                        break
                    if pcm:
                        await ws.send(_chunk(pcm, False))
            except Exception as e:  # socket gone: the reader reports it
                logger.debug("[elevenlabs-stt] pcm pump stopped: %s", type(e).__name__)
                return
            # The audio is over. UNVERIFIED: the reference defines no
            # end-of-stream message; committing on a last (silent) chunk
            # asks for whatever is still uncommitted, and the reader
            # closes shortly after.
            ended.set()
            try:
                await ws.send(_chunk(bytes(640), True))
            except Exception:
                pass
            await asyncio.sleep(2.0)
            try:
                await ws.close()
            except Exception:
                pass

        pump = asyncio.create_task(_pump(), name="elevenlabs-stt-pcm-pump")
        try:
            async for raw in ws:
                self.last_message_mono = time.monotonic()
                self.messages_seen += 1
                if isinstance(raw, (bytes, bytearray)):
                    continue
                try:
                    msg = json.loads(raw)
                except (ValueError, TypeError):
                    continue
                kind = msg.get("message_type")
                if kind == "partial_transcript":
                    text = normalize_transcript(msg.get("text"))
                    if text:
                        yield Transcript(text=text, is_final=False)
                elif kind in ("committed_transcript", "committed_transcript_with_timestamps"):
                    text = normalize_transcript(msg.get("text"))
                    if text:
                        yield Transcript(text=text, is_final=True)
                        # End-of-utterance marker, as Deepgram's
                        # UtteranceEnd gives the client (stt_bridge).
                        yield Transcript(text="", is_final=True)
                    if ended.is_set():
                        break
                elif kind in _REALTIME_SOFT_ERRORS:
                    if not ended.is_set():
                        logger.info("[elevenlabs-stt] %s: %s", kind, safe_error_text(str(msg.get("error")), key))
                elif kind in _REALTIME_ERRORS:
                    raise ProviderError(
                        "elevenlabs", _REALTIME_ERRORS[kind],
                        f"{kind}: {safe_error_text(str(msg.get('error') or ''), key)}",
                    )
                # session_started, warning, keyterms_* and the rest: nothing to do
            else:
                if not ended.is_set() and not self._closed:
                    # The service hung up mid-call; stt_bridge reconnects.
                    raise ProviderError("elevenlabs", "unavailable", "realtime stream closed by the service")
        finally:
            self._closed = True
            if not pump.done():
                pump.cancel()
                try:
                    await pump
                except (asyncio.CancelledError, Exception):
                    pass
            try:
                await ws.close()
            except Exception:
                pass

    # ── batch ─────────────────────────────────────────────────────────

    async def _convert(self, audio: bytes, mime: str, *, diarize: bool, timeout_s: float) -> Dict[str, Any]:
        import aiohttp  # type: ignore

        key = self._require_key()
        form = aiohttp.FormData()
        form.add_field("model_id", self._batch_model)
        form.add_field("file", audio, filename=upload_filename(mime), content_type=(mime or "audio/webm"))
        form.add_field("tag_audio_events", "false")
        if self._language:
            form.add_field("language_code", self._language)
        if diarize:
            form.add_field("diarize", "true")
            form.add_field("timestamps_granularity", "word")
        # UNVERIFIED: `keyterms` is typed as an array; sent as repeated
        # form fields. The reference says keyterms carry a surcharge.
        for term in self._keyterms:
            form.add_field("keyterms", term)
        logger.info(
            "[elevenlabs-stt] batch bytes=%d mime=%s model=%s diarize=%s keyterms=%d",
            len(audio), mime, self._batch_model, diarize, len(self._keyterms),
        )
        timeout = aiohttp.ClientTimeout(total=timeout_s)
        try:
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(
                    f"{self._base}{STT_BATCH_PATH}", data=form, headers={"xi-api-key": key},
                ) as resp:
                    await _raise_for_status(resp, key)
                    return await resp.json(content_type=None)
        except ProviderError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError) as e:
            raise ProviderError("elevenlabs", "unavailable", f"transcription failed: {type(e).__name__}") from None

    async def transcribe(self, audio: bytes, mime: str) -> str:
        self._require_key()
        if not audio:
            return ""
        payload = await self._convert(audio, mime, diarize=False, timeout_s=300)
        return normalize_transcript(_first_transcript(payload).get("text"))

    async def transcribe_diarized(self, audio: bytes, mime: str) -> list:
        self._require_key()
        if not audio:
            return []
        payload = await self._convert(audio, mime, diarize=True, timeout_s=900)
        self.last_diarizer = self._batch_model
        return utterances_from_words(_first_transcript(payload).get("words") or [])

    async def aclose(self) -> None:
        self._closed = True
        if self._ws is not None:
            try:
                await self._ws.close()
            except Exception:  # pragma: no cover
                pass


def _first_transcript(payload: Any) -> Dict[str, Any]:
    """The single-channel body, or the first channel of a multichannel one."""
    if isinstance(payload, dict) and isinstance(payload.get("transcripts"), list) and payload["transcripts"]:
        first = payload["transcripts"][0]
        return first if isinstance(first, dict) else {}
    return payload if isinstance(payload, dict) else {}


def utterances_from_words(words: list) -> list:
    """Scribe's word list -> ``[{speaker, start, text}]`` (the shape
    /v1/transcribe-diarized returns). Speakers are numbered from 0 in
    order of first appearance; audio-event words are left out."""
    speakers: Dict[str, int] = {}
    out: list = []
    current: Optional[Dict[str, Any]] = None
    last_end = 0.0
    for w in words:
        if not isinstance(w, dict):
            continue
        kind = w.get("type") or "word"
        text = str(w.get("text") or "")
        if kind == "audio_event" or not text:
            continue
        if kind == "spacing":
            if current is not None:
                current["text"] += " "
            continue
        label = str(w.get("speaker_id") or "speaker_0")
        speaker = speakers.setdefault(label, len(speakers))
        try:
            start = float(w.get("start") or 0.0)
            end = float(w.get("end") or start)
        except (TypeError, ValueError):
            start = end = last_end
        if current is None or current["speaker"] != speaker or start - last_end >= _UTTERANCE_GAP_S:
            current = {"speaker": speaker, "start": start, "text": ""}
            out.append(current)
        elif current["text"] and not current["text"].endswith(" "):
            current["text"] += " "
        current["text"] += text
        last_end = end
    for u in out:
        u["text"] = normalize_transcript(u["text"])
    return [u for u in out if u["text"]]


_KEY_FIELD = ProviderField(
    name="ELEVENLABS_API_KEY", label="ElevenLabs API key", type="secret", required=True,
    placeholder="sk_…", help_url="https://elevenlabs.io/app/settings/api-keys",
)

STT_INFO = ProviderInfo(
    id="elevenlabs",
    label="ElevenLabs Scribe",
    description="Live and recorded transcription, with speaker labels for meetings.",
    capabilities=frozenset({STT_LIVE, STT_INTERIM, STT_BATCH, STT_DIARIZE, STT_KEYTERMS}),
    fields=(_KEY_FIELD,),
    key_env=KEY_ENV,
    extra_env=("PARLEY_AUDIO_STT_MODEL", "PARLEY_AUDIO_STT_LANGUAGE", BASE_URL_ENV),
)

TTS_INFO = ProviderInfo(
    id="elevenlabs",
    label="ElevenLabs",
    description="Streaming speech in ElevenLabs voices.",
    capabilities=frozenset({TTS_STREAMING}),
    fields=(_KEY_FIELD,),
    key_env=KEY_ENV,
    extra_env=("PARLEY_AUDIO_TTS_VOICE", "PARLEY_AUDIO_TTS_MODEL", BASE_URL_ENV),
)

register_stt_provider("elevenlabs", ElevenLabsSTT, STT_INFO)
register_tts_provider("elevenlabs", ElevenLabsTTS, TTS_INFO)
