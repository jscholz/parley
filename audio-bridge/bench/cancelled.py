"""The cancelled-echo call route: a phone that cancels its own echo.

The iPhone declares echoCancelled, so the bridge asks Sage for input.echo
"cancelled" and the server's echo warm-up protects the first seconds of reply
playback. This module holds the route's pure parts (no Sage, no sage_bench):
route selection, scenario preparation, the client's live-audio-route reports
and the result summary.
"""
import logging
import re

SOCKET, CALL, MEETING, CANCELLED = "socket", "webrtc-call", "webrtc-meeting", "webrtc-call-cancelled"
ROUTES = (SOCKET, CALL, MEETING, CANCELLED)
# Acoustic delay of the phone's speaker-to-mic path when a scenario names none.
DEVICE_DELAY_S = 0.35
# CallAudioRoute.swift: a new output is reported after a 300 ms debounce.
ROUTE_DEBOUNCE_S = 0.3


def webrtc_options(route):
    """(transport mode, echoCancelled) for a WebRTC route."""
    options = {CALL: ("call", False), MEETING: ("meeting", False), CANCELLED: ("call", True)}
    if route not in options:
        raise ValueError(route)
    return options[route]


def prepare(case, route, ir=None, offset_s=0.0, greeting=False):
    """Adjust a loaded scenario for a route. Only the cancelled route keeps
    the scenario's device acoustics (converging / decorrelated canceller).

    ``greeting``: the bridge opens calls with a spoken line (greeting.py,
    only with PARLEY_LIVE_GREETING=1; by default a call opens with a ready
    tone and no reply). Then on the call routes it is reply 1 and a line
    timed from a reply counts it. ``offset_s`` (BENCH_LINE_OFFSET_S) starts
    the script that much later: every line at a fixed time, the scenario's
    inject and canceller restart, and the length, so the caller speaks after
    the greeting as a person would. Without the greeting it is not needed."""
    if greeting and route in (CALL, CANCELLED):
        for line in case.get("lines", []):
            if "after_start" in line or "after_reply" in line:
                line["reply"] = line.get("reply", 1) + 1
    if offset_s:
        for line in case.get("lines", []):
            if "at" in line:
                line["at"] += offset_s
        for key in ("inject",):
            if case.get(key) and "at" in case[key]:
                case[key]["at"] += offset_s
        if "restart_at" in case:
            case["restart_at"] += offset_s
        case["seconds"] = case.get("seconds", 0) + offset_s
    if route == CANCELLED:
        case["settings"].setdefault("input", {})["echo"] = "cancelled"
        case["acoustics"].setdefault("delay", DEVICE_DELAY_S)
    else:
        case["settings"]["input"]["echo"] = "raw"
    # Results are admitted at the model's 1 s step boundaries: 1.2 s typical, ~2.3 s worst.
    if "handover_spoken_within_s" in case.get("expect", {}):
        case["expect"]["handover_spoken_within_s"] = 2.5
    if ir and route != CANCELLED:
        case["acoustics"].update(mode="measured", path=ir, delay=0, gain=1)
    return case


class AudioRoute:
    """The phone's live-audio-route reports: the first one at call start only
    records the output; each change (a canceller restart) is sent after the
    phone's debounce, and the bridge answers it with sage.input.reset."""

    def __init__(self, outputs=("speaker", "receiver")):
        if len(set(outputs)) < 2:
            raise ValueError("Need two outputs to change between")
        self.outputs = tuple(outputs)
        self.index = 0

    def first(self):
        return dict(type="live-audio-route", output=self.outputs[0])

    def change(self):
        """(delay in seconds, message) for the next output."""
        self.index = (self.index + 1) % len(self.outputs)
        return ROUTE_DEBOUNCE_S, dict(type="live-audio-route", output=self.outputs[self.index])


class DropLog:
    """Stands in for live_stt's `logging` and keeps the texts of lines the
    bridge dropped as warm-up (the bench disables logging output)."""
    PATTERN = re.compile(r'speech-to-text line dropped \(warm-up\): "(.*)"', re.S)

    def __init__(self, sink):
        self.sink = sink

    def __getattr__(self, name):
        return getattr(logging, name)

    def info(self, msg, *args, **kwargs):
        text = msg % args if args else msg
        if m := self.PATTERN.search(str(text)):
            self.sink(m.group(1))
        logging.info(msg, *args, **kwargs)


def _words(text):
    return re.findall(r"[a-z']+", (text or "").lower())


def scripted(text, lines, threshold=0.5):
    """True when a user line is mostly words of one of the scenario's lines."""
    words = _words(text)
    if not words:
        return False
    for line in lines:
        said = set(_words(line))
        if said and sum(w in said for w in words) / len(words) >= threshold:
            return True
    return False


def summarize(trace, lines, cuts, *, echo, warmup_dropped, dropped, restarts):
    """The cancelled-route record: echo mode, warm-up units, dropped and
    produced user lines, resets and cuts. Also returns its failures."""
    units = [e for e in trace if e.get("type") == "sage.unit"]
    resets = [dict(t=round(e["t"], 3), reason=e.get("reason")) for e in trace if e.get("type") == "sage.input.reset"]
    routes = [dict(t=round(e["t"], 3), output=e["output"]) for e in trace if e.get("type") == "live-audio-route"]

    def count(selected):
        out = dict(warmup_true=0, warmup_false=0, warmup_absent=0, aec_true=0, aec_false=0)
        for u in selected:
            ev = u.get("evidence") or {}
            out["warmup_" + {True: "true", False: "false"}.get(ev.get("warmup"), "absent")] += 1
            if "aec" in ev:
                out["aec_true" if ev["aec"] else "aec_false"] += 1
        return out

    texts = [line["text"] for line in lines]
    users = [dict(t=round(e["t"], 3), text=e.get("text"), utterance_id=e.get("utterance_id"),
                  scripted=scripted(e.get("text"), texts))
             for e in trace if e.get("type") == "submitted"]
    after = []
    for reset in resets:
        later = [u for u in units if u["t"] > reset["t"]]
        after.append(dict(reset_t=reset["t"], **count(later[:6])))
    summary = dict(
        echo=echo, units=count(units),
        warmup_units=[dict(t=round(u["t"], 3), client_samples=u.get("client_samples"),
                           played_ms=(u.get("evidence") or {}).get("warmup_played_ms"))
                      for u in units if (u.get("evidence") or {}).get("warmup")],
        warmup_dropped=warmup_dropped, dropped=dropped,
        user_lines=users, leaked_lines=[u for u in users if not u["scripted"]],
        route_reports=routes, resets=resets, units_after_reset=after,
        cuts=[dict(c) for c in cuts], false_cuts=sum(bool(c.get("false")) for c in cuts),
    )
    failures = []
    if echo != "cancelled":
        failures.append(f"echo mode {echo!r}, expected 'cancelled'")
    if summary["units"]["aec_true"]:
        failures.append(f"{summary['units']['aec_true']} units carry server canceller evidence (aec true)")
    if not summary["units"]["warmup_true"]:
        failures.append("no warm-up units")
    if summary["leaked_lines"]:
        failures.append(f"{len(summary['leaked_lines'])} user lines from leaked reply audio")
    if len(resets) != restarts:
        failures.append(f"{len(resets)} sage.input.reset sent, expected {restarts}")
    for a in after:
        if not a["warmup_true"]:
            failures.append(f"no warm-up units after the reset at {a['reset_t']} s")
    summary["failures"] = failures
    return summary
