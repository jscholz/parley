"""
Deepgram nova-3 streaming STT adapter.

Mirrors the parameters used by the parley node proxy
(``server.ts`` /ws/deepgram path) so behaviour is identical between the
classic-pipeline path and the WebRTC path: same model, same smart_format,
diarize, endpointing, utterance_end, interim_results.

The bridge feeds us 16 kHz mono int16 PCM (rather than 48 kHz like the
browser path) because aiortc decodes Opus -> 48 kHz and we resample down
inside :mod:`stt_bridge`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
import urllib.parse
from typing import AsyncIterator, Optional

from config import ProviderSpec
from .base import (
    STT_BATCH, STT_DIARIZE, STT_INTERIM, STT_KEYTERMS, STT_LIVE,
    ProviderField, ProviderInfo,
)
from .stt import STTProvider, Transcript, register_stt_provider

# Deepgram drops a streaming socket after ~10s with neither audio nor a
# text message; send KeepAlive after this much silence on our side.
KEEPALIVE_IDLE_S = 4.0
KEEPALIVE_CHECK_S = 1.0

logger = logging.getLogger(__name__)

DEEPGRAM_WS_URL = "wss://api.deepgram.com/v1/listen"
DEEPGRAM_REST_URL = "https://api.deepgram.com/v1/listen"
DEFAULT_MODEL = "nova-3"
DEFAULT_LANGUAGE = "en-US"
DEFAULT_SAMPLE_RATE = 16000

# Collapses any run of whitespace (including the newlines smart_format
# inserts on speaker pauses / paragraph breaks) to a single space.
_WHITESPACE_RE = re.compile(r"\s+")


class DeepgramSTT(STTProvider):
    def __init__(self, spec: ProviderSpec) -> None:
        self._spec = spec
        self._api_key: Optional[str] = spec.get_api_key()
        self._model = str(spec.options.get("model", DEFAULT_MODEL))
        self._language = str(spec.options.get("language", DEFAULT_LANGUAGE))
        self._sample_rate = int(spec.options.get("sample_rate", DEFAULT_SAMPLE_RATE))
        self._diarize = bool(spec.options.get("diarize", True))
        self._smart_format = bool(spec.options.get("smart_format", True))
        self._endpointing = int(spec.options.get("endpointing", 300))
        self._utterance_end_ms = int(spec.options.get("utterance_end_ms", 1500))
        self._keyterms = list(spec.options.get("keyterms", []) or [])
        # Which batch diarizer produced the last transcribe_diarized result
        # ("v2" or "default") — surfaced on /v1/transcribe-diarized.
        self.last_diarizer: Optional[str] = None
        self._ws = None  # type: ignore[assignment]
        self._closed = False
        # ── Liveness telemetry for the STT-hole diagnostics ───────────
        # `last_message_mono` is stamped on EVERY inbound Deepgram frame,
        # including the ones the parser discards (empty interims, empty
        # finals, Metadata, SpeechStarted). stt_bridge's stall detector
        # only ever saw PARSED transcripts, so "Deepgram's socket went
        # silent" and "Deepgram is answering but transcribing his speech
        # as nothing" produced an identical log line — which is exactly
        # the ambiguity that kept the 2026-08-27 holes unattributable.
        # None until the first frame of the current stream arrives.
        self.last_message_mono: Optional[float] = None
        self.messages_seen = 0

    def _build_url(self) -> str:
        params = {
            "model": self._model,
            "language": self._language,
            "smart_format": "true" if self._smart_format else "false",
            "diarize": "true" if self._diarize else "false",
            "filler_words": "false",
            "endpointing": str(self._endpointing),
            "encoding": "linear16",
            "sample_rate": str(self._sample_rate),
            "channels": "1",
            "interim_results": "true",
            "utterance_end_ms": str(self._utterance_end_ms),
        }
        qs = urllib.parse.urlencode(params)
        for kw in self._keyterms:
            # Deepgram supports repeated &keyterm=... params (one per term).
            qs += "&keyterm=" + urllib.parse.quote(str(kw))
        return f"{DEEPGRAM_WS_URL}?{qs}"

    async def stream(self, pcm_iter: AsyncIterator[bytes]) -> AsyncIterator[Transcript]:
        if not self._api_key:
            raise RuntimeError(
                "DeepgramSTT requires an API key.  Set the env var named in "
                "voice.stt.api_key_env (default DEEPGRAM_API_KEY)."
            )

        # websockets is a lazy import so the rest of the gateway can boot
        # without aiortc/websockets installed.  If the user selects the
        # deepgram provider without the optional deps, this is where the
        # error becomes obvious.
        try:
            import websockets  # type: ignore
        except ImportError as exc:  # pragma: no cover
            raise RuntimeError(
                "websockets package not installed; run `pip install hermes-agent[webrtc]`"
            ) from exc

        # Re-arm for THIS stream. `_closed` is the pcm pump's stop flag,
        # and both aclose() and the previous stream()'s finally set it —
        # so without this reset, the FIRST reconnect produced a socket
        # that sent zero audio: _pump_pcm saw _closed on its very first
        # chunk, broke immediately and CloseStream'd. Deepgram then
        # replied Metadata + close, the `async for raw in ws` loop ended
        # WITHOUT raising, and _run_stt read that clean completion as
        # "the track is gone" and broke out of its supervisor loop. Net
        # effect: one transient Deepgram close (its ~10 s idle timeout is
        # routine — the user simply stopped talking) permanently deafened
        # the call, silently, with no error line. That is the 2026-08-23
        # field bug re-created one layer down from where it was fixed.
        self._closed = False
        self.last_message_mono = None
        self.messages_seen = 0

        url = self._build_url()
        # Deepgram authenticates via either Authorization: Token <key> or
        # the WebSocket subprotocol pair ('token', <key>).  We use the
        # header form because subprotocol negotiation is finicky on some
        # client libraries and the header version is rock-solid.
        headers = {"Authorization": f"Token {self._api_key}"}

        # Log keyterm count + first few terms — the only way to verify
        # per-peer biasing actually reaches Deepgram. Without this the
        # only signal was an unlogged query string and we couldn't tell
        # streaming vs spec-mutation bugs apart. Trim to first 5 terms
        # to keep the log line bounded for users with long lists.
        kt_preview = ", ".join(self._keyterms[:5])
        if len(self._keyterms) > 5:
            kt_preview += f", … (+{len(self._keyterms) - 5} more)"
        logger.info(
            "[deepgram-stt] opening %s model=%s lang=%s rate=%d keyterms=%d%s",
            DEEPGRAM_WS_URL, self._model, self._language, self._sample_rate,
            len(self._keyterms),
            f" [{kt_preview}]" if self._keyterms else "",
        )

        # Use the websockets connect API; old/new versions disagree on
        # whether the kwarg is ``extra_headers`` or ``additional_headers``.
        try:
            ws = await websockets.connect(url, additional_headers=headers, max_size=2**20)
        except TypeError:
            ws = await websockets.connect(url, extra_headers=headers, max_size=2**20)

        self._ws = ws

        send_task: Optional[asyncio.Task] = None

        # KeepAlive while no audio flows: when the
        # phone's uplink stalls, the mic track delivers nothing, Deepgram
        # closes the socket after ~10s ("did not receive audio data …",
        # 1011) and the bridge reopened it every ~20s for minutes — 23
        # closes in one evening, read by the health digest as a Deepgram
        # failure. A KeepAlive text frame holds the one socket open until
        # audio resumes (no audio is billed for it).
        last_sent = [time.monotonic()]

        async def _keepalive() -> None:
            try:
                while not self._closed:
                    await asyncio.sleep(KEEPALIVE_CHECK_S)
                    if time.monotonic() - last_sent[0] >= KEEPALIVE_IDLE_S:
                        await ws.send(json.dumps({"type": "KeepAlive"}))
                        last_sent[0] = time.monotonic()
            except asyncio.CancelledError:
                raise
            except Exception:  # socket gone — the reader loop reports it
                pass

        async def _pump_pcm() -> None:
            ka = asyncio.create_task(_keepalive(), name="deepgram-stt-keepalive")
            try:
                async for chunk in pcm_iter:
                    if self._closed:
                        break
                    if not chunk:
                        continue
                    await ws.send(chunk)
                    last_sent[0] = time.monotonic()
            except Exception as e:  # pragma: no cover
                logger.warning("[deepgram-stt] pcm pump stopped: %s", e)
            finally:
                ka.cancel()
                # Tell Deepgram we're done so it flushes the final hypothesis.
                try:
                    await ws.send(json.dumps({"type": "CloseStream"}))
                except Exception:
                    pass

        send_task = asyncio.create_task(_pump_pcm(), name="deepgram-stt-pcm-pump")

        interim_start = None
        try:
            async for raw in ws:
                # Stamp liveness BEFORE any filtering: an empty interim
                # is worthless as a transcript but is decisive evidence
                # that the socket is healthy and Deepgram is chewing on
                # our audio. See the note on last_message_mono.
                self.last_message_mono = time.monotonic()
                self.messages_seen += 1
                if isinstance(raw, (bytes, bytearray)):
                    # We never expect binary frames back from Deepgram on
                    # this path — log and skip.
                    continue
                try:
                    payload = json.loads(raw)
                except (json.JSONDecodeError, TypeError):
                    continue
                msg_type = payload.get("type")
                if msg_type == "Results":
                    for t in _parse_results(payload):
                        interim_start = t.speech_span[0] if not t.is_final and t.speech_span else None
                        yield t
                elif msg_type == "UtteranceEnd":
                    # A delayed boundary for the previous sentence can arrive
                    # after the next interim. Don't promote that interim twice.
                    end = payload.get("last_word_end")
                    if interim_start is not None and isinstance(end, (int, float)) and 0 <= end < interim_start:
                        continue
                    # Emit an empty final to signal end-of-utterance to
                    # callers that want to gate agent dispatch on it.
                    yield Transcript(text="", is_final=True)
                # Metadata / SpeechStarted ignored
        finally:
            self._closed = True
            try:
                await ws.close()
            except Exception:
                pass
            if send_task and not send_task.done():
                send_task.cancel()
                try:
                    await send_task
                except (asyncio.CancelledError, Exception):
                    pass

    async def transcribe(self, audio: bytes, mime: str) -> str:
        return (await self.transcribe_timed(audio, mime))[0]

    async def transcribe_timed(self, audio: bytes, mime: str) -> tuple[str, list | None]:
        """Batch transcribe an audio blob via Deepgram REST /listen; the text
        and each word's (text, start, end) in seconds from the blob's start
        (None when the reply carries no word times).

        Mirrors the streaming-path query parameters (model + language +
        smart_format) so live and memo bubbles read the same way.  We
        do NOT pass diarize/endpointing/utterance_end_ms — those only
        apply to the streaming endpoint.  Whitespace normalization
        matches the streaming parser so both paths emit identically
        formatted strings.
        """
        if not self._api_key:
            raise RuntimeError(
                "DeepgramSTT requires an API key.  Set the env var named in "
                "voice.stt.api_key_env (default DEEPGRAM_API_KEY)."
            )
        if not audio:
            return "", None

        try:
            import aiohttp  # type: ignore
        except ImportError as exc:  # pragma: no cover
            raise RuntimeError(
                "aiohttp not installed; install hermes-agent[messaging] or [webrtc]"
            ) from exc

        params = {
            "model": self._model,
            "language": self._language,
            "smart_format": "true" if self._smart_format else "false",
        }
        qs = urllib.parse.urlencode(params)
        # Deepgram supports repeated &keyterm=... params on /listen for
        # batch the same way as streaming. Without this, memo/dictate
        # blobs sent to the REST endpoint ran un-biased even though
        # streaming was correctly biased — same provider, two paths,
        # different behaviour. Mirror the streaming URL builder.
        for kw in self._keyterms:
            qs += "&keyterm=" + urllib.parse.quote(str(kw))
        url = f"{DEEPGRAM_REST_URL}?{qs}"
        headers = {
            "Authorization": f"Token {self._api_key}",
            "Content-Type": mime or "audio/webm",
        }

        kt_preview = ", ".join(self._keyterms[:5])
        if len(self._keyterms) > 5:
            kt_preview += f", … (+{len(self._keyterms) - 5} more)"
        logger.info(
            "[deepgram-stt] batch transcribe bytes=%d mime=%s model=%s keyterms=%d%s",
            len(audio), mime, self._model,
            len(self._keyterms),
            f" [{kt_preview}]" if self._keyterms else "",
        )

        async with aiohttp.ClientSession() as session:
            async with session.post(url, data=audio, headers=headers) as resp:
                if resp.status != 200:
                    err = (await resp.text())[:200]
                    raise RuntimeError(
                        f"deepgram REST returned {resp.status}: {err}"
                    )
                payload = await resp.json()

        try:
            best = payload.get("results", {}).get("channels", [{}])[0].get("alternatives", [{}])[0]
            text = best.get("transcript", "") or ""
            raw_words = best.get("words") or []
        except (IndexError, AttributeError, TypeError):
            text, raw_words = "", []

        # Same normalization as the streaming Results parser; smart_format
        # injects newlines at speaker pauses / paragraph breaks and we
        # want clean inline text in user bubbles.
        text = _WHITESPACE_RE.sub(" ", text).strip()
        words = [(w.get("punctuated_word") or w.get("word") or "", w["start"], w["end"])
                 for w in raw_words if isinstance(w, dict) and "start" in w and "end" in w] or None
        return text, words

    async def transcribe_diarized(self, audio: bytes, mime: str) -> list:
        """Batch transcribe with SPEAKER labels — the meeting-capture
        canonical pass (capture plan §1.5/§3.3 Phase 3).

        Deliberately a SEPARATE method from :meth:`transcribe`: the
        general batch path must stay diarize-free (see the warning in
        its docstring — diarize params don't belong on the memo path),
        and the diarize pass needs the FULL meeting audio in one call
        (``diarize_model=v2`` is batch-only, and per-chunk speaker ids
        can't be correlated across chunks).

        Returns ``[{speaker: int, start: float_s, text: str}, ...]``
        from Deepgram's utterances — the natural render unit for
        speaker-turn markdown.
        """
        if not self._api_key:
            raise RuntimeError(
                "DeepgramSTT requires an API key.  Set the env var named in "
                "voice.stt.api_key_env (default DEEPGRAM_API_KEY)."
            )
        if not audio:
            return []

        try:
            import aiohttp  # type: ignore
        except ImportError as exc:  # pragma: no cover
            raise RuntimeError(
                "aiohttp not installed; install hermes-agent[messaging] or [webrtc]"
            ) from exc

        # diarize_model=v2 IMPLIES diarization — combining it with
        # diarize=true is an INVALID_QUERY_PARAMETER 400 (verified live
        # 2026-07-08; Deepgram tightened this after the plan's research
        # pass). It is the better diarizer on normal-level audio (four
        # speakers where the default finds two, 2026-10-10) but COLLAPSES
        # quiet recordings to a single speaker — a 63-minute four-person
        # meeting came back as one Speaker 0 (2026-10-09; reproduced
        # deterministically). The proxy now normalises speech level
        # before the call; this fallback covers whatever still slips
        # through: one speaker over minutes of audio is not a monologue,
        # so re-run once with the default diarizer and keep whichever
        # pass heard more people.
        payload = await self._diarize_request(audio, mime, DIARIZE_PARAMS_V2)
        utterances = _parse_diarized_utterances(payload)
        duration = _payload_duration_s(payload)
        speakers = _distinct_speakers(utterances)
        logger.info(
            "[deepgram-stt] diarized batch result: %d utterances, %d speaker(s), %.0fs audio (diarizer=v2)",
            len(utterances), speakers, duration,
        )
        self.last_diarizer = "v2"
        if speakers <= 1 and duration >= DIARIZE_FALLBACK_MIN_S and utterances:
            logger.warning(
                "[deepgram-stt] v2 diarizer found ONE speaker over %.0fs — retrying with the default diarizer",
                duration,
            )
            try:
                alt_payload = await self._diarize_request(audio, mime, DIARIZE_PARAMS_DEFAULT)
                alt = _parse_diarized_utterances(alt_payload)
                alt_speakers = _distinct_speakers(alt)
                logger.info(
                    "[deepgram-stt] diarized batch result: %d utterances, %d speaker(s) (diarizer=default)",
                    len(alt), alt_speakers,
                )
                if alt and alt_speakers > speakers:
                    utterances = alt
                    self.last_diarizer = "default"
            except Exception as exc:  # the v2 result is still a transcript — never lose the meeting
                logger.warning("[deepgram-stt] default-diarizer retry failed: %s", exc)
        return utterances

    async def _diarize_request(self, audio: bytes, mime: str, params: dict) -> dict:
        """One Deepgram REST /listen call with ``params`` (+ model,
        language, keyterms). Seam for the tests."""
        import aiohttp  # type: ignore

        full = {"model": self._model, "language": self._language, **params}
        qs = urllib.parse.urlencode(full)
        for kw in self._keyterms:
            qs += "&keyterm=" + urllib.parse.quote(str(kw))
        url = f"{DEEPGRAM_REST_URL}?{qs}"
        headers = {
            "Authorization": f"Token {self._api_key}",
            "Content-Type": mime or "audio/wav",
        }
        logger.info(
            "[deepgram-stt] diarized batch bytes=%d mime=%s model=%s diarizer=%s",
            len(audio), mime, self._model, params.get("diarize_model") or "default",
        )
        # Long meetings take minutes server-side; generous read timeout.
        timeout = aiohttp.ClientTimeout(total=900)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(url, data=audio, headers=headers) as resp:
                if resp.status != 200:
                    err = (await resp.text())[:200]
                    raise RuntimeError(
                        f"deepgram REST returned {resp.status}: {err}"
                    )
                return await resp.json()

    async def aclose(self) -> None:
        self._closed = True
        if self._ws is not None:
            try:
                await self._ws.close()
            except Exception:  # pragma: no cover
                pass


# Batch diarize parameter sets — see transcribe_diarized.
DIARIZE_PARAMS_V2 = {"smart_format": "true", "diarize_model": "v2", "utterances": "true"}
DIARIZE_PARAMS_DEFAULT = {"smart_format": "true", "diarize": "true", "utterances": "true"}
# One speaker over this much audio triggers the default-diarizer retry.
DIARIZE_FALLBACK_MIN_S = 180.0


def _distinct_speakers(utterances: list) -> int:
    return len({u.get("speaker") for u in utterances})


def _payload_duration_s(payload: dict) -> float:
    try:
        return float((payload.get("metadata") or {}).get("duration") or 0.0)
    except (TypeError, ValueError):
        return 0.0


def _parse_diarized_utterances(payload: dict) -> list:
    """Extract ``[{speaker, start, text}]`` from a Deepgram batch
    response with ``utterances=true``. Defensive: any malformed
    utterance is skipped rather than failing the whole meeting."""
    out = []
    for utt in payload.get("results", {}).get("utterances", []) or []:
        try:
            text = _WHITESPACE_RE.sub(" ", str(utt.get("transcript") or "")).strip()
            if not text:
                continue
            out.append({
                "speaker": int(utt.get("speaker", 0)),
                "start": float(utt.get("start", 0.0)),
                **({"end": utt["end"]} if isinstance(utt.get("end"), (int, float)) else {}),
                "text": text,
            })
        except (TypeError, ValueError):
            continue
    return out


def _parse_results(payload: dict):
    """Convert a Deepgram Results frame into one or more Transcripts."""
    is_final = bool(payload.get("is_final", False))
    channel = payload.get("channel") or {}
    alts = channel.get("alternatives") or []
    if not alts:
        return
    primary = alts[0]
    text = (primary.get("transcript") or "").strip()
    if not text:
        return
    # Normalize whitespace: smart_format=true injects newlines on speaker
    # pauses / paragraph splits, which leak into user bubbles and the
    # agent prompt verbatim. Collapse all whitespace runs to a single
    # space so downstream consumers see clean inline text. Punctuation
    # is preserved (only \s class collapsed).
    text = _WHITESPACE_RE.sub(" ", text).strip()
    if not text:
        return
    confidence = primary.get("confidence")
    speaker = None
    words = primary.get("words") or []
    if words:
        # Use the most-frequent speaker label across the words; Deepgram
        # tags speakers per-word when diarize=true.
        from collections import Counter

        labels = [w.get("speaker") for w in words if w.get("speaker") is not None]
        if labels:
            speaker = str(Counter(labels).most_common(1)[0][0])
    yield Transcript(
        text=text,
        is_final=is_final,
        confidence=float(confidence) if isinstance(confidence, (int, float)) else None,
        speaker=speaker,
        start=payload.get("start"), duration=payload.get("duration"),
        speech_span=(words[0]["start"], words[-1]["end"]) if words and "start" in words[0] and "end" in words[-1] else None,
        words=[(w.get("punctuated_word") or w.get("word") or "", w["start"], w["end"])
               for w in words if "start" in w and "end" in w] or None,
    )


def _factory(spec: ProviderSpec) -> STTProvider:
    return DeepgramSTT(spec)


KEY_FIELD = ProviderField(
    name="DEEPGRAM_API_KEY", label="Deepgram API key", type="secret", required=True,
    help_url="https://console.deepgram.com/",
)

INFO = ProviderInfo(
    id="deepgram",
    label="Deepgram",
    description="Live and recorded transcription, with speaker labels for meetings.",
    capabilities=frozenset({STT_LIVE, STT_INTERIM, STT_BATCH, STT_DIARIZE, STT_KEYTERMS}),
    fields=(KEY_FIELD,),
    key_env=("DEEPGRAM_API_KEY",),
    extra_env=("PARLEY_AUDIO_STT_MODEL", "PARLEY_AUDIO_STT_LANGUAGE"),
)

# Self-register on import.
register_stt_provider("deepgram", _factory, INFO)
