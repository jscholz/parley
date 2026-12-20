#!/usr/bin/env python3
"""Check a real OpenAI-Realtime-compatible WebSocket server against the
"Checklist for a server" in docs/LIVE_VOICE.md.

    python audio-bridge/tools/realtime_probe.py --url ws://127.0.0.1:8000/v1/realtime \\
        [--token KEY] [--model M] [--wav speech.wav] [--image frame.jpg] [--timeout 20] [--json]

One connection, the same session configuration the bridge sends, then:

  1. session         session.update -> session.updated
  2. speech_started  a spoken WAV (or a synthetic voiced signal) at real
                     time, then 1.5 s of silence -> speech_started
  3. output_audio    response.output_audio.delta with item_id + response_id
  4. input_transcript / output_transcript   (recommended, not required)
  5. response_done   response.done with a status
  6. cancel_truncate response.cancel + conversation.item.truncate accepted
  7. function_call   ask_agent called, function_call_output + response.create answered
  8. image_item      an input_image message item accepted (optional)

Prints one PASS/FAIL line per check and a summary; exit status 0 when
every required check passed, else 1. Every wait is bounded by --timeout.

Needs aiohttp and numpy (both in the audio bridge's venv). Imports only
``live_protocol`` from the bridge (a pure module); the session
instructions and tool below are copies of live_voice.INSTRUCTIONS/TOOL,
which cannot be imported without the bridge's media stack.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import json
import os
import sys
import time
import wave
from dataclasses import asdict, dataclass, field
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import aiohttp  # noqa: E402
import numpy as np  # noqa: E402

import live_protocol as proto  # noqa: E402

# ── What the bridge configures (copied from live_voice.py; keep in step) ──

TOOL_NAME = "ask_agent"
INSTRUCTIONS = (
    "You are the voice of the user's personal assistant. You are speaking with the user "
    "in a live call, so answer briefly and naturally, in the language they speak.\n"
    "Behind you is the user's agent. It has their files, memory, tools, accounts and the "
    "history of this chat. You have none of those.\n"
    f"Call {TOOL_NAME} whenever the user wants something done or looked up, asks about "
    "their own data, plans, messages or earlier conversations, or asks anything you are "
    "not sure of. Pass their request in full, in their words, with any detail the agent "
    "needs. Do not guess an answer the agent could give.\n"
    f"{TOOL_NAME} can take a while. Say in a few words that you are on it, then wait. When "
    "the answer arrives, say it in spoken form: short, no lists, links or formatting.\n"
    "Small talk and simple questions about what was just said you answer yourself."
)
TOOL = proto.function_tool(
    TOOL_NAME,
    "Hand a request to the user's agent and get its answer. The agent can use the "
    "user's tools, files, memory and accounts; it may take from seconds to minutes.",
    {
        "type": "object",
        "properties": {
            "request": {
                "type": "string",
                "description": "What the user wants, complete and self-contained, in their words.",
            },
        },
        "required": ["request"],
    },
)
TRANSCRIBE_MODEL = "gpt-transcribe"
CANNED_REPLY = "You have two meetings today: design review at 10 and a call with Sam at 3."

RATE = proto.SAMPLE_RATE
CHUNK_MS = 100
SILENCE_S = 1.5
GRACE_S = 2.0        # "no error within ~2 s" windows (capped by --timeout)

# A 16x16 baseline JPEG (solid colour), for --image's default.
TINY_JPEG = base64.b64decode(
    "/9j//gAQTGF2YzYyLjI4LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJ"
    "CQgICAgJCQoKCgwMCwsODg4RERT/xABNAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAAAwcQAQAAAAAA"
    "AAAAAAAAAAAAAAARAQEAAAAAAAAAAAAAAAAAAAAh/8AAEQgAEAAQAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AggBq9X//2Q=="
)

CHECK_NAMES = [
    "session", "speech_started", "output_audio", "input_transcript", "output_transcript",
    "response_done", "cancel_truncate", "function_call", "image_item",
]
OPTIONAL = {"input_transcript", "output_transcript", "image_item"}


@dataclass
class CheckResult:
    name: str
    ok: bool
    detail: str = ""
    required: bool = True


@dataclass
class _Run:
    """Everything received on the connection, with bounded waits on it."""

    events: List[Dict[str, Any]] = field(default_factory=list)
    sent: List[str] = field(default_factory=list)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    closed: Optional[str] = None

    async def wait(self, pred: Callable[[Dict[str, Any]], bool], since: int, timeout: float) -> Optional[Dict[str, Any]]:
        deadline = time.monotonic() + max(0.0, timeout)
        i = since
        while True:
            while i < len(self.events):
                if pred(self.events[i]):
                    return self.events[i]
                i += 1
            left = deadline - time.monotonic()
            if left <= 0 or self.closed:
                return None
            self.changed.clear()
            try:
                await asyncio.wait_for(self.changed.wait(), left)
            except asyncio.TimeoutError:
                pass

    def find(self, pred: Callable[[Dict[str, Any]], bool], since: int = 0) -> List[Dict[str, Any]]:
        return [e for e in self.events[since:] if pred(e)]

    def active_responses(self) -> List[str]:
        live: Dict[str, bool] = {}
        for e in self.events:
            rid = (e.get("response") or {}).get("id")
            if e["type"] == proto.S_RESPONSE_CREATED and rid:
                live[rid] = True
            elif e["type"] == proto.S_RESPONSE_DONE and rid:
                live.pop(rid, None)
        return list(live)

    async def idle(self, timeout: float) -> bool:
        """Wait until no response is in progress (the bridge never sends
        response.create while one is)."""
        deadline = time.monotonic() + timeout
        while self.active_responses():
            left = deadline - time.monotonic()
            if left <= 0 or self.closed:
                return False
            self.changed.clear()
            try:
                await asyncio.wait_for(self.changed.wait(), left)
            except asyncio.TimeoutError:
                pass
        return True


def _is(kind: str) -> Callable[[Dict[str, Any]], bool]:
    return lambda e: e.get("type") == kind


def _error_text(e: Dict[str, Any]) -> str:
    s = proto.error_summary(e)
    return ": ".join(x for x in (s["code"] or s["type"], s["message"]) if x) or "error"


# ── Audio input ──────────────────────────────────────────────────────

def read_wav(path: str) -> bytes:
    """A PCM16 WAV as 24 kHz mono PCM16 (downmixed, linearly resampled)."""
    with wave.open(path, "rb") as w:
        if w.getsampwidth() != 2:
            raise ValueError(f"{path}: {8 * w.getsampwidth()}-bit samples; need 16-bit PCM")
        rate, channels = w.getframerate(), w.getnchannels()
        raw = w.readframes(w.getnframes())
    a = np.frombuffer(raw, dtype="<i2").astype(np.float64)
    if channels > 1:
        a = a.reshape(-1, channels).mean(axis=1)
    if rate != RATE and len(a):
        n = int(round(len(a) * RATE / rate))
        a = np.interp(np.arange(n) * (rate / RATE), np.arange(len(a)), a)
    return np.clip(np.round(a), -32768, 32767).astype("<i2").tobytes()


def synth_voice(seconds: float = 2.0) -> bytes:
    """Something speech-like for VAD: a 120 Hz harmonic buzz with vowel-ish
    formants and a 4 Hz syllable envelope. Not speech; a real VAD may
    ignore it."""
    t = np.arange(int(RATE * seconds)) / RATE
    f0 = 120 + 15 * np.sin(2 * np.pi * 0.7 * t)
    phase = 2 * np.pi * np.cumsum(f0) / RATE
    sig = np.zeros_like(t)
    for k in range(1, 30):
        hz = 120 * k
        gain = sum(np.exp(-((hz - f) / bw) ** 2) for f, bw in ((700, 130), (1200, 150), (2600, 250))) + 0.05
        sig += gain / k ** 0.5 * np.sin(k * phase)
    env = 0.35 + 0.65 * np.clip(np.sin(2 * np.pi * 4 * t), 0, None)
    sig *= env / np.max(np.abs(sig))
    return (sig * 9000).astype("<i2").tobytes()


# ── The probe ────────────────────────────────────────────────────────

def _ws_url(url: str, model: Optional[str]) -> str:
    parts = urlsplit(url)
    scheme = {"http": "ws", "https": "wss"}.get(parts.scheme, parts.scheme)
    query = parse_qsl(parts.query)
    if model and not any(k == "model" for k, _ in query):
        query.append(("model", model))
    return urlunsplit((scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))


async def run_probe(
    url: str,
    token: Optional[str] = None,
    wav: Optional[str] = None,
    image: Optional[str] = None,
    timeout: float = 20.0,
    *,
    model: Optional[str] = None,
    pace: float = 1.0,
    log: Callable[[str], None] = lambda _msg: None,
) -> List[CheckResult]:
    """Run every check against *url*; one CheckResult per CHECK_NAMES entry.

    ``pace`` scales the real-time audio pacing (0 = as fast as possible,
    for tests). ``log`` receives one-line progress notes."""
    results: Dict[str, CheckResult] = {}

    def record(name: str, ok: bool, detail: str = "") -> None:
        results[name] = CheckResult(name, ok, detail, name not in OPTIONAL)

    def finish(reason: str = "") -> List[CheckResult]:
        for name in CHECK_NAMES:
            if name not in results:
                record(name, False, f"not run: {reason}" if reason else "not run")
        return [results[n] for n in CHECK_NAMES]

    if wav:
        pcm = read_wav(wav)
        audio_note = f"{wav} ({len(pcm) / 2 / RATE:.1f} s)"
    else:
        pcm = synth_voice()
        audio_note = "synthetic voiced signal (no --wav); a real VAD may not trigger on it"
    jpeg = open(image, "rb").read() if image else TINY_JPEG
    grace = min(GRACE_S, timeout)
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    run = _Run()

    async with aiohttp.ClientSession() as http:
        try:
            ws = await asyncio.wait_for(
                http.ws_connect(_ws_url(url, model), headers=headers, heartbeat=20, max_msg_size=0),
                timeout)
        except aiohttp.WSServerHandshakeError as exc:
            record("session", False, f"handshake refused: HTTP {exc.status}")
            return finish("no connection")
        except (asyncio.TimeoutError, aiohttp.ClientError, OSError) as exc:
            record("session", False, f"connect failed: {type(exc).__name__}: {exc}".rstrip(": "))
            return finish("no connection")

        async def reader() -> None:
            try:
                async for msg in ws:
                    if msg.type != aiohttp.WSMsgType.TEXT:
                        continue
                    event = proto.parse(msg.data)
                    if event is not None:
                        event["_t"] = time.monotonic()
                        run.events.append(event)
                        run.changed.set()
            finally:
                run.closed = f"socket closed (code {ws.close_code})"
                run.changed.set()

        async def send(event: Dict[str, Any]) -> None:
            if run.closed:
                raise ConnectionError(run.closed)
            run.sent.append(event["type"])
            await ws.send_str(json.dumps(event))

        reader_task = asyncio.create_task(reader())
        try:
            await _checks(run, send, record, pcm, audio_note, jpeg, timeout, grace, pace, log)
        except ConnectionError as exc:
            log(f"connection lost: {exc}")
        finally:
            await ws.close()
            reader_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await reader_task
        out = finish(run.closed or "connection lost")
    counts: Dict[str, int] = {}
    for e in run.events:
        counts[e["type"]] = counts.get(e["type"], 0) + 1
    log("received: " + ", ".join(f"{k} x{v}" for k, v in sorted(counts.items())))
    errors = [_error_text(e) for e in run.events if e["type"] == proto.S_ERROR]
    if errors:
        log("error events: " + " | ".join(errors))
    return out


async def _checks(run: _Run, send, record, pcm: bytes, audio_note: str, jpeg: bytes,
                  timeout: float, grace: float, pace: float, log) -> None:
    # 1. session.update -> session.updated
    await send(proto.session_update(instructions=INSTRUCTIONS, tools=[TOOL], transcription_model=TRANSCRIBE_MODEL))
    got = await run.wait(lambda e: e["type"] in (proto.S_SESSION_UPDATED, proto.S_ERROR), 0, timeout)
    created = bool(run.find(_is(proto.S_SESSION_CREATED)))
    if got is None:
        record("session", False, f"no session.updated within {timeout:g} s" + ("" if created else " (no session.created either)"))
    elif got["type"] == proto.S_ERROR:
        record("session", False, f"session.update answered with error: {_error_text(got)}")
    else:
        record("session", True, "session.updated" + ("" if created else " (note: no session.created was sent)"))
    log(f"session: {'ok' if got and got['type'] == proto.S_SESSION_UPDATED else 'not acknowledged'}")

    # 2. audio turn -> speech_started (and the auto response)
    log(f"streaming audio: {audio_note}, then {SILENCE_S:g} s silence")
    audio_start = len(run.events)
    step = RATE * 2 * CHUNK_MS // 1000
    silence = b"\0" * int(RATE * 2 * SILENCE_S)
    t0 = time.monotonic()
    for n, i in enumerate(range(0, len(pcm + silence), step)):
        await send(proto.audio_append((pcm + silence)[i:i + step]))
        delay = t0 + (n + 1) * CHUNK_MS / 1000 * pace - time.monotonic()
        await asyncio.sleep(max(0.0, delay))
    started = await run.wait(_is(proto.S_SPEECH_STARTED), audio_start, grace)
    stopped = bool(run.find(_is(proto.S_SPEECH_STOPPED), audio_start))
    if started:
        record("speech_started", True, "speech_started" + (", speech_stopped" if stopped else " (no speech_stopped)"))
    else:
        record("speech_started", False, f"no input_audio_buffer.speech_started for {audio_note}")

    # 3-5. the response to that turn (or, if no turn was detected, one asked for in text)
    resp_start = audio_start
    if started:
        if not await run.wait(_is(proto.S_RESPONSE_CREATED), audio_start, timeout):
            log("no response to the audio turn; asking for one in text")
            started = None
    if not started:
        await run.idle(timeout)
        resp_start = len(run.events)
        await send(_user_text("Say hello in one short sentence."))
        await send(proto.response_create())
    created_ev = await run.wait(_is(proto.S_RESPONSE_CREATED), resp_start, timeout)
    rid = ((created_ev or {}).get("response") or {}).get("id")
    done = None
    if created_ev:
        done = await run.wait(lambda e: e["type"] == proto.S_RESPONSE_DONE
                              and (e.get("response") or {}).get("id") == rid, resp_start, timeout)
    if created_ev is None:
        msg = f"no response.created within {timeout:g} s"
        for name in ("output_audio", "output_transcript", "response_done"):
            record(name, False, msg)
    else:
        deltas = run.find(_is(proto.S_AUDIO_DELTA), resp_start)
        if not deltas:
            record("output_audio", False, "response.created but no response.output_audio.delta")
        else:
            missing = [k for k in ("item_id", "response_id") if not all(d.get(k) for d in deltas)]
            nbytes = sum(len(proto.decode_audio(d)) for d in deltas)
            if missing:
                record("output_audio", False, f"{len(deltas)} audio deltas, some without {' / '.join(missing)}")
            else:
                record("output_audio", True, f"{len(deltas)} deltas, {nbytes / 2 / RATE:.2f} s of audio")
        tdeltas = run.find(_is(proto.S_AUDIO_TRANSCRIPT_DELTA), resp_start)
        tdone = run.find(_is(proto.S_AUDIO_TRANSCRIPT_DONE), resp_start)
        if tdone:
            record("output_transcript", True, f"{len(tdeltas)} deltas, done: {_short(tdone[-1].get('transcript'))}")
        else:
            record("output_transcript", False, "no response.output_audio_transcript.done"
                   + (f" ({len(tdeltas)} deltas)" if tdeltas else ""))
        if done is None:
            record("response_done", False, f"response {rid} started but no response.done within {timeout:g} s")
        else:
            status = (done.get("response") or {}).get("status")
            record("response_done", bool(status), f"status {status}" if status else "response.done without a status")
    if started:
        tr = await run.wait(_is(proto.S_INPUT_TRANSCRIPT_DONE), audio_start, grace)
        if tr:
            record("input_transcript", True, _short(tr.get("transcript")))
        else:
            failed = run.find(_is(proto.S_INPUT_TRANSCRIPT_FAILED), audio_start)
            record("input_transcript", False, "transcription failed" if failed
                   else "no conversation.item.input_audio_transcription.completed")
    else:
        record("input_transcript", False, "not tested: no audio turn was detected")

    # 6. cancel + truncate
    await run.idle(timeout)
    start = len(run.events)
    await send(_user_text("Please count slowly from one to thirty."))
    await send(proto.response_create())
    first = await run.wait(_is(proto.S_AUDIO_DELTA), start, timeout)
    if first is None:
        record("cancel_truncate", False, f"no audio delta to interrupt within {timeout:g} s")
    else:
        rid, iid = first.get("response_id"), first.get("item_id")
        heard = sum(len(proto.decode_audio(d)) for d in run.find(
            lambda e: e["type"] == proto.S_AUDIO_DELTA and e.get("item_id") == iid, start))
        end_ms = min(200, heard // 2 * 1000 // RATE) // 20 * 20
        mark = len(run.events)
        await send(dict(proto.item_truncate(iid or "", end_ms), event_id="probe_truncate"))
        await send(dict(proto.response_cancel(rid), event_id="probe_cancel"))
        resp_done = await run.wait(lambda e: e["type"] == proto.S_RESPONSE_DONE
                                   and (e.get("response") or {}).get("id") == rid, start, timeout)
        await asyncio.sleep(grace)
        bad = [e for e in run.find(_is(proto.S_ERROR), mark) if not _benign_cancel_error(e)]
        if bad:
            record("cancel_truncate", False, "error after cancel/truncate: " + _error_text(bad[0]))
        elif resp_done is None:
            record("cancel_truncate", False, f"no response.done for {rid} after response.cancel")
        else:
            statuses = [(e.get("response") or {}).get("status") for e in run.find(
                lambda e: e["type"] == proto.S_RESPONSE_DONE and (e.get("response") or {}).get("id") == rid, start)]
            status = proto.STATUS_CANCELLED if proto.STATUS_CANCELLED in statuses else statuses[0]
            if status != proto.STATUS_CANCELLED:
                status = f"{status} (it finished before the cancel arrived)"
            record("cancel_truncate", True, f"truncate at {end_ms} ms + cancel accepted; response.done {status}")

    # 7. function call round trip
    await run.idle(timeout)
    start = len(run.events)
    await send(_user_text(f"Use the {TOOL_NAME} tool to ask my agent: what is on my calendar today?"))
    await send(proto.response_create())
    call_ev = await run.wait(lambda e: bool(proto.function_calls(e)), start, timeout)
    if call_ev is None:
        record("function_call", False, f"model did not call {TOOL_NAME} within {timeout:g} s")
    else:
        call = proto.function_calls(call_ev)[0]
        await run.idle(timeout)
        mark = len(run.events)
        await send(proto.function_output(call["call_id"], {"reply": CANNED_REPLY}))
        await send(proto.response_create())
        answered = await run.wait(lambda e: e["type"] in (proto.S_AUDIO_DELTA, proto.S_AUDIO_TRANSCRIPT_DELTA,
                                                          proto.S_AUDIO_TRANSCRIPT_DONE), mark, timeout)
        errs = run.find(_is(proto.S_ERROR), mark)
        if call["name"] != TOOL_NAME:
            record("function_call", False, f"model called {call['name']!r}, not {TOOL_NAME}")
        elif answered is None:
            record("function_call", False, "ask_agent called, but no reply after the function_call_output"
                   + (f" (error: {_error_text(errs[0])})" if errs else ""))
        else:
            record("function_call", True, f"ask_agent({_short(call['arguments'], 60)}) -> reply spoken")

    # 8. image item
    await run.idle(timeout)
    mark = len(run.events)
    await send(dict(proto.input_image_item(base64.b64encode(jpeg).decode("ascii")), event_id="probe_image"))
    await asyncio.sleep(grace)
    errs = run.find(_is(proto.S_ERROR), mark)
    added = run.find(_is(proto.S_ITEM_ADDED), mark)
    if errs:
        record("image_item", False, "error: " + _error_text(errs[0]))
    else:
        record("image_item", True, f"no error within {grace:g} s"
               + ("; conversation.item.added received" if added else "; no item added/created event"))


def _user_text(text: str) -> Dict[str, Any]:
    return {"type": proto.C_ITEM_CREATE,
            "item": {"type": proto.ITEM_MESSAGE, "role": "user",
                     "content": [{"type": "input_text", "text": text}]}}


def _benign_cancel_error(e: Dict[str, Any]) -> bool:
    code = proto.error_summary(e)["code"]
    return "cancel" in code and "not_active" in code


def _short(text: Any, n: int = 40) -> str:
    s = " ".join(str(text or "").split())
    return repr(s if len(s) <= n else s[: n - 1] + "…")


# ── CLI ──────────────────────────────────────────────────────────────

def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Check a Realtime-compatible server against docs/LIVE_VOICE.md.")
    ap.add_argument("--url", required=True, help="ws(s):// (or http(s)://) URL of the server")
    ap.add_argument("--token", help="sent as Authorization: Bearer <token>")
    ap.add_argument("--model", help="added as the model query parameter")
    ap.add_argument("--wav", help="16 or 24 kHz mono PCM16 WAV of someone speaking")
    ap.add_argument("--image", help="JPEG to send as an input_image item")
    ap.add_argument("--timeout", type=float, default=20.0, help="bound on every wait, seconds (default 20)")
    ap.add_argument("--json", action="store_true", help="print the results as JSON")
    args = ap.parse_args(argv)

    notes: List[str] = []
    log = notes.append if args.json else (lambda m: print(f"  · {m}", flush=True))
    try:
        results = asyncio.run(run_probe(args.url, args.token, args.wav, args.image, args.timeout,
                                        model=args.model, log=log))
    except (OSError, ValueError) as exc:
        print(f"realtime_probe: {exc}", file=sys.stderr)
        return 2
    ok = all(r.ok for r in results if r.required)
    if args.json:
        print(json.dumps({"ok": ok, "checks": [asdict(r) for r in results], "notes": notes}, indent=2))
    else:
        for r in results:
            tag = "PASS" if r.ok else ("FAIL" if r.required else "FAIL (optional)")
            print(f"{tag:<16} {r.name:<18} {r.detail}")
        req = [r for r in results if r.required]
        print(f"\n{sum(r.ok for r in req)}/{len(req)} required checks passed, "
              f"{sum(r.ok for r in results if not r.required)}/{len(results) - len(req)} optional"
              f" -> {'OK' if ok else 'NOT COMPATIBLE'}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
