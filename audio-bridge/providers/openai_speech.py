"""
OpenAI adapters: speech-to-text (live over the Realtime transcription
WebSocket, and recorded files) and text-to-speech.

Written from the documentation as read on 2026-12-19; NOT exercised
against the real service (no account). The tests replay the documented
wire formats from local fakes. Points the pages leave open are marked
UNVERIFIED below.

Key: ``PARLEY_OPENAI_SPEECH_KEY``, else ``OPENAI_API_KEY`` (header
``Authorization: Bearer``). ``PARLEY_OPENAI_SPEECH_BASE_URL`` points both
adapters at another server that implements the same routes.
"""

from __future__ import annotations

import array
import asyncio
import base64
import json
import logging
import os
import re
from typing import Any, AsyncIterator, Dict, List, Optional

from config import ProviderSpec
from pcm import PcmResampler
from .base import (
    STT_BATCH, STT_INTERIM, STT_KEYTERMS, STT_LIVE, TTS_STREAMING,
    CapabilityMissing, ProviderError, ProviderField, ProviderInfo,
    error_kind_for_status, normalize_transcript, resolve_api_key,
    safe_error_text, sentence_chunks, upload_filename, ws_connect,
)
from .stt import STTProvider, Transcript, register_stt_provider
from .tts import TTSProvider, register_tts_provider

logger = logging.getLogger(__name__)

KEY_ENV = ("PARLEY_OPENAI_SPEECH_KEY", "OPENAI_API_KEY")
BASE_URL_ENV = "PARLEY_OPENAI_SPEECH_BASE_URL"
DEFAULT_BASE_URL = "https://api.openai.com"

# POST {base}/v1/audio/speech — chunked audio body.
#   https://developers.openai.com/api/docs/guides/text-to-speech
#   https://developers.openai.com/api/reference/resources/audio
TTS_PATH = "/v1/audio/speech"
# The guide (2026-12-19) marks every model this route accepts (tts-1,
# tts-1-hd, gpt-4o-mini-tts) deprecated, shutdown 2027-01-06, and names
# no replacement on this route. Until then this is the one that takes
# `instructions`; afterwards the adapter still serves any server that
# keeps the route (PARLEY_OPENAI_SPEECH_BASE_URL).
DEFAULT_TTS_MODEL = "gpt-4o-mini-tts"
DEFAULT_TTS_VOICE = "marin"  # the guide's pick, with cedar, for quality
# response_format "pcm": "raw samples in 24kHz (16-bit signed,
# low-endian), without the header". UNVERIFIED: mono is assumed.
TTS_PCM_RATE = 24000
TTS_MAX_INPUT_CHARS = 4096
BRIDGE_RATE = 16000

# POST {base}/v1/audio/transcriptions — multipart, one recording.
#   https://developers.openai.com/api/docs/guides/speech-to-text
#   https://developers.openai.com/api/reference/resources/audio
TRANSCRIBE_PATH = "/v1/audio/transcriptions"
# The only model the reference still lists as current for this route.
DEFAULT_BATCH_MODEL = "gpt-transcribe"
MAX_UPLOAD_BYTES = 25 * 1024 * 1024  # "Files can be up to 25 MB."

# wss://…/v1/realtime?intent=transcription — JSON events, base64 audio.
#   https://developers.openai.com/api/docs/guides/realtime-transcription
#   https://developers.openai.com/api/reference/resources/realtime/client-events
#   https://developers.openai.com/api/reference/resources/realtime/server-events
REALTIME_PATH = "/v1/realtime?intent=transcription"
DEFAULT_REALTIME_MODEL = "gpt-live-transcribe"
REALTIME_PCM_RATE = 24000  # "Only a 24kHz sample rate is supported."

EV_SESSION_UPDATE = "session.update"
EV_APPEND = "input_audio_buffer.append"
EV_COMMIT = "input_audio_buffer.commit"
EV_TX_DELTA = "conversation.item.input_audio_transcription.delta"
EV_TX_DONE = "conversation.item.input_audio_transcription.completed"
EV_TX_FAILED = "conversation.item.input_audio_transcription.failed"
EV_ERROR = "error"

# Speech detection for closing a phrase. gpt-live-transcribe has no
# server-side turn detection ("must be set to null"), so the bridge
# decides when a phrase is over and commits it.
_SPEECH_PEAK = 500          # int16 peak that counts as voice (about -36 dBFS)
_MIN_SPEECH_FRAMES = 5      # 100 ms of voice before a commit is worth sending
_DEFAULT_ENDPOINT_MS = 500


def _base_url(spec: ProviderSpec) -> str:
    return str(spec.options.get("base_url") or os.environ.get(BASE_URL_ENV) or DEFAULT_BASE_URL).rstrip("/")


def _language(spec: ProviderSpec) -> Optional[str]:
    lang = str(spec.options.get("language") or "").strip()
    return (lang.split("-")[0].lower() or None) if lang else None


def _is_current_transcribe_model(model: str) -> bool:
    """gpt-transcribe and gpt-live-transcribe take `languages` / `keywords`;
    older and third-party models take `language` / `prompt`."""
    return model.startswith("gpt-transcribe") or model.startswith("gpt-live-transcribe")


def _error_message(body: str, key: Optional[str]) -> str:
    """`{"error": {"message": …}}` when the body is that, else the text."""
    try:
        err = json.loads(body).get("error")
        if isinstance(err, dict) and err.get("message"):
            return safe_error_text(str(err["message"]), key)
    except (ValueError, AttributeError):
        pass
    return safe_error_text(body, key)


async def _raise_for_status(resp, key: Optional[str]) -> None:
    if resp.status == 200:
        return
    raise ProviderError(
        "openai", error_kind_for_status(resp.status),
        f"HTTP {resp.status}: {_error_message(await resp.text(), key)}", resp.status,
    )


class OpenAITTS(TTSProvider):
    def __init__(self, spec: ProviderSpec) -> None:
        self._key = resolve_api_key(spec, KEY_ENV)
        self._base = _base_url(spec)
        self._model = str(spec.options.get("model") or DEFAULT_TTS_MODEL)
        voice = str(spec.options.get("voice") or "").strip()
        if voice.startswith("aura-"):  # a Deepgram voice from the client's picker
            logger.info("[openai-tts] ignoring non-OpenAI voice %r", voice)
            voice = ""
        self._voice = voice or DEFAULT_TTS_VOICE
        self._instructions = str(spec.options.get("instructions") or "").strip()
        self._session = None

    async def _ensure_session(self):
        if self._session is None:
            import aiohttp  # type: ignore
            self._session = aiohttp.ClientSession()
        return self._session

    async def _synth_chunk(self, text: str) -> AsyncIterator[bytes]:
        import aiohttp  # type: ignore

        session = await self._ensure_session()
        body: Dict[str, Any] = {
            "model": self._model,
            "input": text[:TTS_MAX_INPUT_CHARS],
            "voice": self._voice,
            "response_format": "pcm",
        }
        if self._instructions:
            body["instructions"] = self._instructions
        headers = {"Authorization": f"Bearer {self._key}", "Content-Type": "application/json"}
        resampler = PcmResampler(TTS_PCM_RATE, BRIDGE_RATE)
        received = 0
        try:
            async with session.post(f"{self._base}{TTS_PATH}", json=body, headers=headers) as resp:
                await _raise_for_status(resp, self._key)
                async for chunk in resp.content.iter_chunked(4096):
                    if not chunk:
                        continue
                    received += len(chunk)
                    out = resampler.convert(chunk)
                    if out:
                        yield out
        except ProviderError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError) as e:
            raise ProviderError(
                "openai", "unavailable",
                f"speech stream broke after {received} bytes: {type(e).__name__}",
            ) from None
        tail = resampler.flush()
        if tail:
            yield tail
        if not received:
            logger.warning("[openai-tts] 200 with no audio for %d chars", len(text))

    async def synth(self, text_iter: AsyncIterator[str]) -> AsyncIterator[bytes]:
        if not self._key:
            raise ProviderError("openai", "auth", "no API key (set PARLEY_OPENAI_SPEECH_KEY or OPENAI_API_KEY)")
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


class PhraseEndpointer:
    """Decides when a spoken phrase has ended, from 16 kHz int16 frames.

    ``feed`` returns True once: after at least ``_MIN_SPEECH_FRAMES`` of
    voice, on the first run of ``silence_ms`` without any. Peak level is
    a crude detector; it is enough here because the half-duplex gate in
    stt_bridge already replaces the mic with digital silence while the
    agent speaks.
    """

    def __init__(self, silence_ms: int, frame_ms: int = 20) -> None:
        self._silence_frames_needed = max(1, int(silence_ms / frame_ms))
        self._speech_frames = 0
        self._silence_run = 0

    def feed(self, pcm: bytes) -> bool:
        samples = array.array("h", pcm[: len(pcm) - (len(pcm) % 2)])
        voiced = bool(samples) and max(max(samples), -min(samples)) >= _SPEECH_PEAK
        if voiced:
            self._speech_frames += 1
            self._silence_run = 0
            return False
        if self._speech_frames < _MIN_SPEECH_FRAMES:
            return False
        self._silence_run += 1
        if self._silence_run >= self._silence_frames_needed:
            self._speech_frames = 0
            self._silence_run = 0
            return True
        return False

    @property
    def has_speech(self) -> bool:
        return self._speech_frames >= _MIN_SPEECH_FRAMES


class OpenAISTT(STTProvider):
    def __init__(self, spec: ProviderSpec) -> None:
        self._key = resolve_api_key(spec, KEY_ENV)
        self._base = _base_url(spec)
        model = str(spec.options.get("model") or "").strip()
        live = "live" in model or "realtime" in model
        self._realtime_model = model if model and live else DEFAULT_REALTIME_MODEL
        self._batch_model = model if model and not live else DEFAULT_BATCH_MODEL
        self._language = _language(spec)
        self._keyterms = [str(t).strip() for t in (spec.options.get("keyterms") or []) if str(t).strip()]
        self._endpoint_ms = int(spec.options.get("endpointing") or _DEFAULT_ENDPOINT_MS)
        # "bridge": the bridge closes phrases (works with every model).
        # "server": ask the service for server_vad instead.
        self._vad = str(spec.options.get("vad") or "bridge")
        self._ws = None
        self._closed = False
        self.last_message_mono: Optional[float] = None
        self.messages_seen = 0

    def _require_key(self) -> str:
        if not self._key:
            raise ProviderError("openai", "auth", "no API key (set PARLEY_OPENAI_SPEECH_KEY or OPENAI_API_KEY)")
        return self._key

    # ── live ──────────────────────────────────────────────────────────

    def _session_update(self) -> Dict[str, Any]:
        transcription: Dict[str, Any] = {"model": self._realtime_model}
        current = _is_current_transcribe_model(self._realtime_model)
        if self._language:
            if current:
                transcription["languages"] = [self._language]
            else:
                transcription["language"] = self._language
        if self._keyterms:
            if current:
                transcription["keywords"] = self._keyterms
            else:
                transcription["prompt"] = ", ".join(self._keyterms)
        turn_detection: Any = None
        if self._vad == "server":
            turn_detection = {"type": "server_vad", "silence_duration_ms": self._endpoint_ms}
        return {
            "type": EV_SESSION_UPDATE,
            "session": {
                "type": "transcription",
                "audio": {"input": {
                    "format": {"type": "audio/pcm", "rate": REALTIME_PCM_RATE},
                    "transcription": transcription,
                    "turn_detection": turn_detection,
                }},
            },
        }

    async def stream(self, pcm_iter: AsyncIterator[bytes]) -> AsyncIterator[Transcript]:
        import time

        key = self._require_key()
        self._closed = False
        self.last_message_mono = None
        self.messages_seen = 0
        url = re.sub(r"^http", "ws", self._base) + REALTIME_PATH
        logger.info(
            "[openai-stt] opening %s model=%s lang=%s keyterms=%d vad=%s",
            REALTIME_PATH, self._realtime_model, self._language or "auto", len(self._keyterms), self._vad,
        )
        try:
            ws = await ws_connect(url, {"Authorization": f"Bearer {key}"}, max_size=2**22)
        except ProviderError as e:
            raise ProviderError("openai", e.kind, str(e).split(": ", 1)[-1], e.status) from None
        self._ws = ws
        await ws.send(json.dumps(self._session_update()))
        ended = asyncio.Event()
        pending_commits = 0

        async def _pump() -> None:
            nonlocal pending_commits
            resampler = PcmResampler(BRIDGE_RATE, REALTIME_PCM_RATE)
            endpointer = PhraseEndpointer(self._endpoint_ms)
            bridge_vad = self._vad != "server"
            try:
                async for pcm in pcm_iter:
                    if self._closed:
                        break
                    if not pcm:
                        continue
                    out = resampler.convert(pcm)
                    if out:
                        await ws.send(json.dumps({
                            "type": EV_APPEND,
                            "audio": base64.b64encode(out).decode("ascii"),
                        }))
                    if bridge_vad and endpointer.feed(pcm):
                        pending_commits += 1
                        await ws.send(json.dumps({"type": EV_COMMIT}))
                if bridge_vad and endpointer.has_speech:
                    pending_commits += 1
                    await ws.send(json.dumps({"type": EV_COMMIT}))
            except Exception as e:  # socket gone: the reader reports it
                logger.debug("[openai-stt] pcm pump stopped: %s", type(e).__name__)
                return
            ended.set()
            # Leave time for the last phrase's transcript, then hang up.
            for _ in range(50):
                if pending_commits <= 0:
                    break
                await asyncio.sleep(0.1)
            try:
                await ws.close()
            except Exception:
                pass

        pump = asyncio.create_task(_pump(), name="openai-stt-pcm-pump")
        partial: Dict[str, str] = {}
        try:
            async for raw in ws:
                self.last_message_mono = time.monotonic()
                self.messages_seen += 1
                if isinstance(raw, (bytes, bytearray)):
                    continue
                try:
                    ev = json.loads(raw)
                except (ValueError, TypeError):
                    continue
                kind = ev.get("type")
                item = str(ev.get("item_id") or "")
                if kind == EV_TX_DELTA:
                    partial[item] = partial.get(item, "") + str(ev.get("delta") or "")
                    text = normalize_transcript(partial[item])
                    if text:
                        yield Transcript(text=text, is_final=False)
                elif kind == EV_TX_DONE:
                    pending_commits = max(0, pending_commits - 1)
                    text = normalize_transcript(ev.get("transcript")) or normalize_transcript(partial.get(item))
                    partial.pop(item, None)
                    if text:
                        yield Transcript(text=text, is_final=True)
                        yield Transcript(text="", is_final=True)  # end of utterance
                elif kind == EV_TX_FAILED:
                    pending_commits = max(0, pending_commits - 1)
                    partial.pop(item, None)
                    err = ev.get("error") or {}
                    logger.warning(
                        "[openai-stt] transcription failed for one phrase: %s",
                        safe_error_text(str(err.get("message") or err.get("code") or ""), key),
                    )
                elif kind == EV_ERROR:
                    err = ev.get("error") or {}
                    code = str(err.get("code") or err.get("type") or "error")
                    message = safe_error_text(str(err.get("message") or ""), key)
                    # UNVERIFIED: the reference documents the error event's
                    # shape and that committing an empty buffer is an error,
                    # but not the code strings; these are matched loosely.
                    if "commit_empty" in code or "buffer_empty" in code:
                        # Our endpointer heard a phrase the service did not.
                        pending_commits = max(0, pending_commits - 1)
                        continue
                    kind_ = "auth" if "auth" in code or "api_key" in code else (
                        "rate_limit" if "rate_limit" in code or "quota" in code else "unavailable")
                    if kind_ == "unavailable" and str(err.get("type")) == "invalid_request_error":
                        # "Most errors are recoverable and the session will stay open."
                        logger.warning("[openai-stt] %s: %s", code, message)
                        continue
                    raise ProviderError("openai", kind_, f"{code}: {message}")
            else:
                if not ended.is_set() and not self._closed:
                    raise ProviderError("openai", "unavailable", "realtime stream closed by the service")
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

    async def transcribe(self, audio: bytes, mime: str) -> str:
        import aiohttp  # type: ignore

        key = self._require_key()
        if not audio:
            return ""
        if len(audio) > MAX_UPLOAD_BYTES:
            raise ProviderError(
                "openai", "bad_request",
                f"recording is {len(audio) // (1024 * 1024)} MB; this route accepts at most 25 MB",
            )
        current = _is_current_transcribe_model(self._batch_model)
        form = aiohttp.FormData()
        form.add_field("file", audio, filename=upload_filename(mime), content_type=(mime or "audio/webm"))
        form.add_field("model", self._batch_model)
        form.add_field("response_format", "json")
        # UNVERIFIED: the reference types `languages` and `keywords` as
        # arrays without showing the multipart spelling; the bracketed
        # form is the one its other array fields (`include[]`) use.
        if self._language:
            form.add_field("languages[]" if current else "language", self._language)
        if self._keyterms:
            if current:
                for term in self._keyterms:
                    form.add_field("keywords[]", term)
            else:
                form.add_field("prompt", ", ".join(self._keyterms))
        logger.info(
            "[openai-stt] batch bytes=%d mime=%s model=%s keyterms=%d",
            len(audio), mime, self._batch_model, len(self._keyterms),
        )
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=300)) as session:
                async with session.post(
                    f"{self._base}{TRANSCRIBE_PATH}", data=form,
                    headers={"Authorization": f"Bearer {key}"},
                ) as resp:
                    await _raise_for_status(resp, key)
                    payload = await resp.json(content_type=None)
        except ProviderError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError) as e:
            raise ProviderError("openai", "unavailable", f"transcription failed: {type(e).__name__}") from None
        return normalize_transcript(payload.get("text") if isinstance(payload, dict) else "")

    async def transcribe_diarized(self, audio: bytes, mime: str) -> list:
        # The one diarizing model on this route (gpt-4o-transcribe-diarize)
        # is deprecated and capped at 25 MB, about an hour of meeting audio.
        raise CapabilityMissing("openai", "diarize", "no current OpenAI transcription model labels speakers")

    async def aclose(self) -> None:
        self._closed = True
        if self._ws is not None:
            try:
                await self._ws.close()
            except Exception:  # pragma: no cover
                pass


_KEY_FIELD = ProviderField(
    name="PARLEY_OPENAI_SPEECH_KEY", label="OpenAI API key", type="secret", required=True,
    placeholder="sk-…", help_url="https://platform.openai.com/api-keys",
)

STT_INFO = ProviderInfo(
    id="openai",
    label="OpenAI",
    description="Live and recorded transcription.",
    capabilities=frozenset({STT_LIVE, STT_INTERIM, STT_BATCH, STT_KEYTERMS}),
    fields=(_KEY_FIELD,),
    key_env=KEY_ENV,
    extra_env=("PARLEY_AUDIO_STT_MODEL", "PARLEY_AUDIO_STT_LANGUAGE", BASE_URL_ENV),
)

TTS_INFO = ProviderInfo(
    id="openai",
    label="OpenAI",
    description="Streaming speech in OpenAI voices.",
    capabilities=frozenset({TTS_STREAMING}),
    fields=(_KEY_FIELD,),
    key_env=KEY_ENV,
    extra_env=("PARLEY_AUDIO_TTS_VOICE", "PARLEY_AUDIO_TTS_MODEL", BASE_URL_ENV),
    # The speech guide's built-in voices; marin and cedar are its picks for quality.
    voices=tuple((v, v.capitalize()) for v in (
        "marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "fable",
        "nova", "onyx", "sage", "shimmer", "verse",
    )),
    note="OpenAI retires the models behind this route on 2027-01-06; after that it needs "
         "a compatible server (PARLEY_OPENAI_SPEECH_BASE_URL).",
)

register_stt_provider("openai", OpenAISTT, STT_INFO)
register_tts_provider("openai", OpenAITTS, TTS_INFO)
