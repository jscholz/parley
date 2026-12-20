"""
"Test connection" for the live-voice slot (POST /v1/live/test).

Run FROM THE BRIDGE because the bridge is the machine that has to reach the
Realtime-compatible server during a call: a server the browser can reach
but the bridge cannot is a broken setup, and the reverse is a working one.

One short look, at most one connection, never longer than ~15 s:

  1. capacity  GET <http(s) form of the URL's host>/api/health, when the
               server has one (Sage: {ready, busy, conversations,
               max_conversations}). A full server is reported as busy
               WITHOUT connecting: a test must not take the last slot
               from someone's call.
  2. reachable the WebSocket handshake (401/403 = the key was refused,
               503 = busy, anything else = unreachable).
  3. session   session.update (the bridge's own) -> session.updated.
  4. audio     ~2 s of a voiced test signal at real time, then silence:
               the time until the server reacts to it (speech_started,
               a response, or audio back). A model that waits for real
               words may not react to the test signal; that is reported
               as "no reaction", not as a failure of the connection. An
               explicit error, or the server closing the connection, IS a
               failure (state ``failed``).

The answer never contains a key, nor any text the server wrote (a
provider can echo the credential it was given): server errors become
fixed words (live_protocol.safe_error_detail). ``server`` is
scheme://host/path only.

The test makes the bridge contact an address the caller chose, so it is
kept small: http(s)/ws(s) URLs only, no redirects followed, one test at a
time (signaling answers 429 to a second), and never longer than
``OVERALL_TIMEOUT_S``. Who may call it at all is the proxy's to decide.
"""

from __future__ import annotations

import asyncio
import json
import time
import urllib.parse
from typing import Any, Dict, Optional

import live_protocol as proto
from providers.base import ProviderError, ws_connect

HEALTH_TIMEOUT_S = 3.0
CONNECT_TIMEOUT_S = 8.0
SESSION_TIMEOUT_S = 6.0
SIGNAL_S = 2.0
SILENCE_S = 2.0
REACTION_WAIT_S = 6.0          # after the signal ends
CHUNK_MS = 100
OVERALL_TIMEOUT_S = 25.0

STATES = ("reachable", "busy", "refused", "unreachable", "failed", "not_configured")
URL_SCHEMES = frozenset({"http", "https", "ws", "wss"})

# One test at a time, process-wide (signaling.handle_live_test).
TEST_LOCK = asyncio.Lock()


def url_allowed(url: str) -> bool:
    """Only http(s)/ws(s) addresses with a host may be tested."""
    try:
        parts = urllib.parse.urlsplit(str(url or "").strip())
    except ValueError:
        return False
    return parts.scheme.lower() in URL_SCHEMES and bool(parts.hostname)

REACTIONS = (proto.S_SPEECH_STARTED, proto.S_RESPONSE_CREATED, proto.S_AUDIO_DELTA,
             proto.S_INPUT_TRANSCRIPT_DELTA, proto.S_INPUT_TRANSCRIPT_DONE)


def health_url(ws_url: str) -> str:
    """The server's /api/health on the same host (ws -> http, wss -> https)."""
    parts = urllib.parse.urlsplit(ws_url)
    scheme = {"ws": "http", "wss": "https"}.get(parts.scheme, parts.scheme)
    return urllib.parse.urlunsplit((scheme, parts.netloc, "/api/health", "", ""))


def public_server(ws_url: str) -> str:
    """Where, never with what: no query (a token may ride there), no user info."""
    parts = urllib.parse.urlsplit(ws_url)
    host = parts.hostname or ""
    if parts.port:
        host = f"{host}:{parts.port}"
    return urllib.parse.urlunsplit((parts.scheme, host, parts.path, "", ""))


def read_health(doc: Any) -> Optional[Dict[str, Any]]:
    """The capacity fields of a health document, or None when it has none."""
    if not isinstance(doc, dict) or "ready" not in doc:
        return None
    out: Dict[str, Any] = {"ready": doc.get("ready") is True, "busy": doc.get("busy") is True}
    for key in ("conversations", "max_conversations"):
        if isinstance(doc.get(key), int):
            out[key] = doc[key]
    return out


def test_signal(seconds: float = SIGNAL_S) -> bytes:
    """Something voice-like (a 120 Hz harmonic buzz with vowel formants and a
    4 Hz syllable rhythm), 24 kHz mono PCM16. Not speech."""
    import numpy as np

    rate = proto.SAMPLE_RATE
    t = np.arange(int(rate * seconds)) / rate
    f0 = 120 + 15 * np.sin(2 * np.pi * 0.7 * t)
    phase = 2 * np.pi * np.cumsum(f0) / rate
    sig = np.zeros_like(t)
    for k in range(1, 30):
        hz = 120 * k
        gain = sum(np.exp(-((hz - f) / bw) ** 2) for f, bw in ((700, 130), (1200, 150), (2600, 250))) + 0.05
        sig += gain / k ** 0.5 * np.sin(k * phase)
    env = 0.35 + 0.65 * np.clip(np.sin(2 * np.pi * 4 * t), 0, None)
    sig *= env / np.max(np.abs(sig))
    return (sig * 9000).astype("<i2").tobytes()


async def fetch_health(ws_url: str, *, timeout: float = HEALTH_TIMEOUT_S) -> Optional[Dict[str, Any]]:
    """GET /api/health; None when there is none (OpenAI), or it says nothing usable."""
    import aiohttp

    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout)) as http:
            # No redirects: the test talks to the address it was given only.
            async with http.get(health_url(ws_url), headers={"Accept": "application/json"},
                                allow_redirects=False) as r:
                if r.status != 200:
                    return None
                return read_health(await r.json(content_type=None))
    except Exception:
        return None


def _result(state: str, detail: str, server: str, health, checks) -> Dict[str, Any]:
    return {"state": state, "detail": detail, "server": server, "health": health, "checks": checks}


async def run_test(config, *, signal: Optional[bytes] = None, pace: float = 1.0,
                   instructions: str = "", tools=None, timeout: float = OVERALL_TIMEOUT_S) -> Dict[str, Any]:
    """Test ``config`` (a live_voice.LiveConfig). ``pace`` scales real-time
    pacing of the test signal (0 = as fast as possible, for tests). Never
    longer than ``timeout``."""
    if not config.configured:
        return _result("not_configured", "No server address to test.", "", None,
                       {"reachable": None, "session": None, "audio": None})
    if not url_allowed(config.url):
        return _result("unreachable", "Only http, https, ws and wss addresses can be tested.", "", None,
                       {"reachable": None, "session": None, "audio": None})
    checks: Dict[str, Any] = {"reachable": None, "session": None, "audio": None}
    server = public_server(config.ws_url())
    try:
        return await asyncio.wait_for(
            _run_test(config, checks, signal=signal, pace=pace, instructions=instructions, tools=tools), timeout)
    except asyncio.TimeoutError:
        return _result("unreachable", f"The test did not finish within {timeout:g} s.", server, None, checks)


async def _run_test(config, checks: Dict[str, Any], *, signal: Optional[bytes], pace: float,
                    instructions: str, tools) -> Dict[str, Any]:
    url = config.ws_url()
    server = public_server(url)

    health = await fetch_health(url)
    if health is not None:
        if not health["ready"]:
            checks["reachable"] = True
            return _result("busy", "The server is up but still starting. Try again in a minute.", server, health, checks)
        if health["busy"]:
            checks["reachable"] = True
            return _result("busy", "The server is up, and busy with other calls right now.", server, health, checks)

    try:
        ws = await asyncio.wait_for(ws_connect(url, config.headers(), max_size=2**24), CONNECT_TIMEOUT_S)
    except ProviderError as e:
        if e.kind == "auth":
            checks["reachable"] = True
            return _result("refused", f"The server refused the key (HTTP {e.status}).", server, health, checks)
        if e.status == 503:
            checks["reachable"] = True
            return _result("busy", "The server is up, and busy with other calls right now.", server, health, checks)
        checks["reachable"] = False
        return _result("unreachable", f"The server answered, but refused the connection (HTTP {e.status}).", server, health, checks)
    except asyncio.TimeoutError:
        checks["reachable"] = False
        return _result("unreachable", f"No answer within {CONNECT_TIMEOUT_S:g} s.", server, health, checks)
    except Exception as e:  # DNS, refused, TLS
        checks["reachable"] = False
        return _result("unreachable", f"Could not connect ({type(e).__name__}).", server, health, checks)

    checks["reachable"] = True
    events: list = []
    changed = asyncio.Event()

    async def reader() -> None:
        try:
            async for raw in ws:
                event = proto.parse(raw)
                if event is not None:
                    event["_t"] = time.monotonic()
                    events.append(event)
                    changed.set()
        except Exception:
            pass
        finally:
            changed.set()

    async def wait_for(pred, since: int, timeout: float):
        deadline = time.monotonic() + timeout
        i = since
        while True:
            while i < len(events):
                if pred(events[i]):
                    return events[i]
                i += 1
            left = deadline - time.monotonic()
            if left <= 0 or reader_task.done():
                return None
            changed.clear()
            try:
                await asyncio.wait_for(changed.wait(), left)
            except asyncio.TimeoutError:
                pass

    reader_task = asyncio.create_task(reader())
    try:
        await ws.send(json.dumps(proto.session_update(
            instructions=instructions, tools=list(tools or []), voice=config.voice,
            transcription_model=config.transcribe_model)))
        got = await wait_for(lambda e: e["type"] in (proto.S_SESSION_UPDATED, proto.S_ERROR), 0, SESSION_TIMEOUT_S)
        if got is None or got["type"] == proto.S_ERROR:
            checks["session"] = False
            why = (proto.safe_error_detail(proto.error_summary(got), config.api_key) if got
                   else f"no answer to the session setup within {SESSION_TIMEOUT_S:g} s")
            return _result("unreachable", f"Connected, but the session did not start: {why}.", server, health, checks)
        checks["session"] = True

        pcm = test_signal() if signal is None else signal
        pcm += b"\0" * int(proto.SAMPLE_RATE * 2 * SILENCE_S)
        mark = len(events)
        step = proto.SAMPLE_RATE * 2 * CHUNK_MS // 1000
        t0 = time.monotonic()
        reaction = None
        outcome = REACTIONS + (proto.S_ERROR,)

        def audio_failed(why: str) -> Dict[str, Any]:
            checks["audio"] = {"ok": False, "ms": None, "event": proto.S_ERROR}
            return _result("failed", f"Connected and the session started, but the server rejected the test audio: {why}.",
                           server, health, checks)

        for n, i in enumerate(range(0, len(pcm), step)):
            if reader_task.done():
                break
            await ws.send(json.dumps(proto.audio_append(pcm[i:i + step])))
            reaction = reaction or next((e for e in events[mark:] if e["type"] in outcome), None)
            if reaction is not None and reaction["type"] == proto.S_ERROR:
                break
            delay = t0 + (n + 1) * CHUNK_MS / 1000 * pace - time.monotonic()
            await asyncio.sleep(max(0.0, delay))
        if reaction is None:
            reaction = await wait_for(lambda e: e["type"] in outcome, mark, REACTION_WAIT_S * (pace or 0.05))
        if reaction is not None and reaction["type"] == proto.S_ERROR:
            return audio_failed(proto.safe_error_detail(proto.error_summary(reaction), config.api_key))
        if reaction is None and reader_task.done():
            checks["audio"] = {"ok": False, "ms": None, "event": None}
            return _result("failed", "Connected and the session started, but the server closed the connection "
                           "during the test audio.", server, health, checks)
        if reaction is None:
            checks["audio"] = {"ok": False, "ms": None, "event": None}
            return _result("reachable", "Connected and the session started. The server did not react to the test "
                           "signal (a model may wait for real words); a call will tell.", server, health, checks)
        ms = int(round((reaction["_t"] - t0) * 1000))
        checks["audio"] = {"ok": True, "ms": ms, "event": reaction["type"]}
        return _result("reachable", "Connected; the server heard the test audio.", server, health, checks)
    except Exception as e:
        checks["session"] = checks["session"] or False
        return _result("unreachable", f"The connection dropped during the test ({type(e).__name__}).", server, health, checks)
    finally:
        try:
            await ws.close()
        except Exception:
            pass
        reader_task.cancel()
        try:
            await reader_task
        except BaseException:
            pass


def config_from_request(body: Dict[str, Any], environ=None):
    """The LiveConfig to test: the values the person typed (env names, from
    the proxy), over what the bridge was started with when they typed none."""
    import live_voice

    saved = live_voice.LiveConfig.from_env(environ)
    values = body.get("values") if isinstance(body.get("values"), dict) else {}
    given = {k: str(v).strip() for k, v in values.items() if isinstance(v, str) and str(v).strip()}
    if not given.get("PARLEY_LIVE_URL"):
        return saved
    return live_voice.LiveConfig(
        url=given["PARLEY_LIVE_URL"],
        api_key=given.get("PARLEY_LIVE_API_KEY"),
        model=given.get("PARLEY_LIVE_MODEL"),
        voice=given.get("PARLEY_LIVE_VOICE"),
        transcribe_model=saved.transcribe_model,
    )


__all__ = ["OVERALL_TIMEOUT_S", "STATES", "TEST_LOCK", "config_from_request", "fetch_health", "health_url",
           "public_server", "read_health", "run_test", "test_signal", "url_allowed"]
