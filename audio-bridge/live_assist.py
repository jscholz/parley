"""Per-connection Sage policy. Only function_call_arguments.done dispatches work."""
import asyncio
import json
import logging
import re
from dataclasses import dataclass
from typing import Awaitable, Callable

from sage_assist import Assist, Completion, ExternalTranscripts, OpenAICompatibleDecider, Profile

from agent_turn import AgentReply
from live_context import Identity, LiveConfig, StartContext
from live_text import MEETING_PREAMBLE, meeting_public, plain_text, split_verifier_footer, spoken, verifier_notice
from live_stt import SttPort, Transcriber


@dataclass(frozen=True)
class AssistPort:
    """Callbacks and a snapshot of this provider connection's context."""
    context: StartContext
    identity: Identity
    handover_allowed: bool
    seed: tuple[tuple[str, str], ...]
    scope: Callable[[], dict]
    send: Callable[[dict], Awaitable[bool]]
    transcript: Callable[[str, str], None]
    request_agent: Callable[..., Awaitable[AgentReply]]
    completion: Callable[..., None]
    emit: Callable[[dict], bool]
    record: Callable[[str, bytes], None]
    # The server warms up the phone's echo canceller on this connection
    # (cancelled echo, not a meeting): drop speech-to-text lines it protected.
    echo_warmup: bool = False
    # What Assist said of a hand-over answer changed: (the row's meta, now carrying
    # spoken_part / truncated / read_stopped, the full answer). The session decides
    # whether the hand-over row needs a write for it.
    shaped: Callable[[dict, str], None] = lambda meta, answer: None
    # Withdraw the agent turn of a hand-over by its row meta (Sinks.cancel): never waits.
    cancel_agent: Callable[[dict], bool] = lambda meta: False
    # A hand-over withdrawn after its answer came back (Assist dropped that answer):
    # (the row meta, the answer). The session records the row as cancelled.
    withdrawn: Callable[[dict, str], None] = lambda meta, answer: None
    # Assist sent a hand-over's answer as ``sage.inject`` with its call id (after it stopped
    # the voice's own reply to that request): (call id, the inject's event id). The reply
    # that reads it has source ``inject`` + that id instead of ``result`` + the call id.
    answer_inject: Callable[[str, str], None] = lambda call_id, command_id: None
    # Assist stopped the voice's own reply (decision ``silenced``): its reply id. That
    # reply ends cancelled by Assist, not interrupted by anything the listener said.
    silenced: Callable[[str], None] = lambda reply_id: None


# Said where Assist left part of an answer out; the whole answer is in the chat.
TRUNCATED_NOTE = "The rest is in the chat."
# Answers kept until Assist reports the last of what it said of them (assist.result
# with nothing left, or assist.read_stopped). A short answer cut once, or a reading
# that never finished (the call ended mid-read), stays until pushed out.
MAX_PENDING_RESULTS = 128
# assist.read_stopped reasons for a reading the listener stopped after the last part
# went to speech (it was said, or cut while being said). Any other reason (the server
# cancelled, rejected or let expire that part's inject) means that part was never said.
READ_ON_STOPS = frozenset({"interrupted", "muted", "quiet", "new_utterance"})


def hosted_request(meta):
    # Hosted checks have no structured kind/verdict on the Sage wire.
    match = re.search(r'The voice model has already answered the person:\s*["“](.+?)["”]\.?\s*(?:Write two lines.*)?$', meta["request"], re.S | re.I)
    if match:
        meta.update(kind="check", voicedAnswer=match[1], request=meta["request"][:match.start()].strip())


def profile(config: LiveConfig, identity: Identity):
    name = identity.label
    if not name.strip():
        return None
    owner = config.owner
    return Profile(agent=dict(name=name[:64], aliases=list(identity.aliases)),
                   user=dict(name=owner[:64]) if owner else {},
                   abilities=identity.about, context="meeting" if config.meeting else "call")


def public_result(text, *, user_name, whole=True):
    """What Assist may say: the public part, as plain words. The note that details went to the
    owner's screen comes FIRST, so cutting a long answer can never drop it. An agent's answer
    (``whole``) is not cut here: Assist speaks whole sentences within its budget and reports what
    it left out. Anything else through this filter (a supervisor's "say", a check's correction)
    is not shaped by Assist, so it is capped here.

    Hermes' failed-edit footer is never spoken. The owner still learns something failed: one plain
    sentence, FIRST like the screen note, so shaping a long answer cannot cut it."""
    text, failed = split_verifier_footer(text)
    if failed:
        text = f"{verifier_notice(failed)}\n{text.lstrip()}"
    if re.search(r"\bPRIVATE:", text, re.I):
        text = f"I've put the details on {user_name}'s screen.\n" + meeting_public(text, fallback="")
    return plain_text(text.strip()) if whole else spoken(text.strip())


def shaping_options(config: LiveConfig) -> dict:
    """Assist's answer-shaping options: the note always, word budgets only when configured."""
    options = dict(truncated_note=TRUNCATED_NOTE)
    if config.spoken_words is not None:
        options["spoken_words"] = config.spoken_words
    if config.long_spoken_words is not None:
        options["long_spoken_words"] = config.long_spoken_words
    if config.long_parts is not None:
        options["long_parts"] = config.long_parts
    return options


def wrap_request(context: StartContext, query, identity):
    prefix = MEETING_PREAMBLE if context.config.meeting else ""
    if url := context.meeting_url:
        prefix += f"[Capture {url.split('/')[-2]}. Live transcript: GET {url}]\n"
    if identity:
        prefix += f"[{', '.join(identity.names)} refers to you, the agent.]\n"
    return prefix + query


class BridgeLink:
    """VoiceSession owns the socket and feeds this ordered, per-generation link."""

    profile_receipts = True

    def __init__(self, port: AssistPort):
        self.port = port
        self.incoming = asyncio.Queue(128)
        self.source = ExternalTranscripts()
        self.calls = {}
        self.checks = {}
        self.requests = {}
        self.answers = {}
        self.asking = {}    # call id -> the row meta of a hand-over the agent is still answering
        self.returned = {}  # call id -> the row meta of a recent hand-over whose ask has returned
        self.restarts = {}  # utterance id -> the user_message_id of the hand-over a steer withdrew
        # utterance id -> the reply it interrupted, until its transcript is judged (watch_interrupter)
        self.interrupters = {}
        cfg = port.context.config
        url, model, token = cfg.decider_url, cfg.decider_model, cfg.token
        self.relay = OpenAICompatibleDecider(url, model, token, {"reasoning_effort": "none"})
        p = profile(cfg, port.identity)
        names = None if cfg.meeting else ()
        if cfg.meeting and not p:
            names = ("Agent",)
        self.stt = Transcriber(SttPort(port.emit, port.record, self.source.submit), port.context.stt_spec,
                               list(p.names if p else ()), cfg.lead_s, warmup=port.echo_warmup)
        self.assist = Assist(
            self, self.source, self if url and token else None, profile=p, names=names,
            check_options={"parley_check": True}, agent=self.ask if port.handover_allowed else None,
            # A running hand-over can be withdrawn, or changed by cancelling it and asking again
            # (steer() always declines: see its docstring). The library offers these in calls only.
            on_steer=self.steer if port.handover_allowed and not cfg.meeting else None,
            on_cancel=self.cancel if port.handover_allowed and not cfg.meeting else None,
            result_filter=self.public,
            request_wrapper=self.wrap, on_decision=self.decision, log=self.log,
            on_utterance=self.stt.event, on_event=self.sync_names,
            # In a meeting the supervisor judges whether a turn is meant for the agent; the wake name
            # is a sure trigger, not the only one (let the model tell
            # "talking to it" from "talking to each other" before adding hard rules).
            judged_address=bool(cfg.meeting),
            # The one-call audit that replaces supervisor + check + backend. "shadow" acts on the
            # current path and only logs what the merged audit would have done, for comparison.
            audit=cfg.audit,
            # Strip recognised text that matches what the agent was playing. The library turns
            # this on by itself only for raw-echo sessions; on a call where the phone cancels
            # echo, a faint tail of a reply ("Sure.") still reached speech-to-text and was filed
            # as the caller's line (2026-12-25). Clients report what they played, so the filter
            # compares against played audio.
            self_speech_filter=True,
            # Hand Assist the whole answer: it speaks whole sentences within its word budget, says
            # the note when it left something out, and logs assist.result with what it said.
            **shaping_options(cfg),
        )
        self.assist.observe_context(port.seed)
        self.reader = asyncio.create_task(self.assist.run())

    def clear_profile(self):
        self.assist.profile = None
        self.assist.names = ("Agent",) if self.port.context.config.meeting else ()
        if self.stt.task:
            self.stt.restart([])

    async def update_profile(self, value):
        await self.assist.update_profile(value)

    async def mute(self, muted):
        await self.assist.mute(muted)

    async def playback(self, item, **fields):
        await self.assist.playback(item, **fields)

    def set_attention(self, seconds):
        self.assist.attention_s = seconds

    def start_input(self, cleaned):
        if cleaned:
            self.stt.source = "cleaned"
        return self.stt.source

    @property
    def stats(self):
        return self.stt.stats

    def feed(self, pcm):
        self.stt.feed(pcm)

    def answered(self, uid, sample):
        self.stt.answered(uid, sample)

    def cleaned(self, event):
        self.stt.cleaned(event)

    def fall_back(self, reason):
        self.stt.fall_back(reason)

    async def receive(self, event, *, tool_call):
        if tool_call:
            self.calls[event["call_id"]] = dict(event.get("sage") or {})
        await self.incoming.put(event)

    def rearm_warmup(self):
        self.stt.rearm()

    async def sync_names(self, event):
        if event["type"] == "sage.unit":
            self.stt.unit(event)
        elif event["type"] == "session.updated":
            self.assist.wake_enabled = self.assist.speak != "always"
            p = self.assist.profile
            names = list(p.names) if p else []
            if self.port.context.config.meeting:
                self.assist.names = tuple(names) or ("Agent",)
            if names != self.stt.names and self.stt.task:
                self.stt.restart(names)

    async def events(self):
        while True:
            yield await self.incoming.get()

    async def send(self, event):
        if not await self.port.send(event):
            raise ConnectionError("Live session closed")

    async def aclose(self):
        tasks = [self.reader] + ([self.stt.task] if self.stt.task else [])
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def decision(self, event):
        # The client library reports every notified event here, not only
        # decisions (a shadow comparison has no "decision" field).
        if event.get("type") != "assist.decision":
            return
        uid = event["utterance_id"]
        logging.info("[assist] %s (%s) utterance=%s%s", event["decision"], event.get("reason"), uid,
                     f" call={event['call_id']}" if event.get("call_id") else "")
        if event["decision"] == "silenced" and isinstance(event.get("reply_id"), str):
            self.port.silenced(event["reply_id"])
        if event["decision"] == "delegate":
            self.requests[uid] = event.get("query") or ""
            if len(self.requests) > 128:
                del self.requests[next(iter(self.requests))]
            if event.get("reason") == "steer_restart":
                # The new hand-over gets its own row, linked to the one it replaces.
                withdrawn = self.handover(event.get("call_id")) or {}
                if withdrawn.get("user_message_id"):
                    self.restarts[uid] = withdrawn["user_message_id"]
                    if len(self.restarts) > 32:
                        del self.restarts[next(iter(self.restarts))]

    def watch_interrupter(self, uid, reply, cause):
        """Log, once its transcript is judged, what became of an utterance
        that interrupted a reply: whether the self-speech filter found it to
        be the agent's own words (all removed), and how long it was."""
        self.interrupters[uid] = dict(reply=reply, cause=cause, stripped=0)
        while len(self.interrupters) > 32:
            del self.interrupters[next(iter(self.interrupters))]

    def _interrupter_outcome(self, event):
        kind, uid = event["type"], event.get("utterance_id")
        watch = getattr(self, "interrupters", {}).get(uid) if uid else None
        if watch is None:
            return
        text = event.get("text") if isinstance(event.get("text"), str) else ""
        if kind == "assist.stripped":
            watch["stripped"] += len(text)
            return
        if kind not in ("assist.dropped", "assist.transcript"):
            return
        del self.interrupters[uid]
        if kind == "assist.dropped":
            reason = event.get("reason") or "implausible"
            logging.info("[live] interruption of reply %s (%s) by utterance %s: transcript dropped, "
                         "self_speech_removed_all=%s reason=%s chars=%d",
                         watch["reply"], watch["cause"], uid, reason == "self_speech", reason, len(text))
        else:
            logging.info("[live] interruption of reply %s (%s) by utterance %s: transcript kept, "
                         "self_speech_removed_all=False chars=%d self_speech_stripped_chars=%d",
                         watch["reply"], watch["cause"], uid, len(text), watch["stripped"])

    def log(self, event):
        kind = event["type"]
        self._interrupter_outcome(event)
        if kind == "assist.audit_shadow":
            agree = event.get("separate") == event.get("merged")
            logging.info("[assist] shadow utterance=%s separate=%s (%d ms) merged=%s (%d ms) %s%s",
                         event.get("utterance_id"), event.get("separate"), event.get("separate_ms") or 0,
                         event.get("merged"), event.get("merged_ms") or 0, "agree" if agree else "DIFFER",
                         f" error={event['error']}" if event.get("error") else "")
            return
        if kind == "assist.warning":
            logging.warning("[assist] %s", {k: v for k, v in event.items() if k != "type"})
            return
        if kind == "assist.transcript":
            self.port.transcript(event["utterance_id"], event["text"])
        elif kind == "assist.command":
            self.command(event.get("event") or {})
        elif kind == "assist.result":
            self.result(event)
        elif kind == "assist.read_stopped":
            self.read_stopped(event)
        elif kind == "assist.error":
            logging.warning("[assist] %s", event.get("error"))
            self.answers.pop(event.get("call_id"), None)
        elif kind == "assist.check_started":
            self.checks[event["call_id"]] = event
        elif kind == "assist.check":
            check = self.checks.pop(event["call_id"], {})
            if "result" in check:
                meta, answer = check["result"]
                verdict = "confirmed" if event["confirmed"] else "corrected" if event["correction"] else "unknown"
                self.port.completion(meta, answer, verdict, event["correction"])

    def command(self, event):
        """A command Assist is about to send. An inject that carries a call id delivers that
        hand-over's answer (the ``sage.inject`` form Assist uses after a stopped reply); a
        read-on part carries none, and the first part already tied the answer to its row."""
        if event.get("type") == "sage.inject" and isinstance(event.get("call_id"), str) \
                and isinstance(event.get("event_id"), str):
            self.port.answer_inject(event["call_id"], event["event_id"])

    def public(self, text, *, user_name):
        """Assist's result filter. An answer this link just handed Assist is shaped by Assist."""
        whole = any(text == entry["answer"] for entry in self.answers.values())
        return public_result(text, user_name=user_name, whole=whole)

    def result(self, event):
        """Assist sent (part of) an answer to speech. Once it did not send all of it at once,
        the hand-over row records what went to speech so far (``spoken_part``, the parts
        joined in order) and whether anything is still unsaid (``truncated``); its ``answer``
        stays whole. A reading on (``part`` 2, 3, …) updates the same row."""
        cid = event.get("call_id")
        entry = self.answers.get(cid)
        if entry is None:
            return
        entry["parts"].append(event.get("spoken") or "")
        remainder = bool(event.get("remainder"))
        if remainder:
            self.answers[cid] = self.answers.pop(cid)  # later parts may follow: keep it the newest
        else:
            del self.answers[cid]
            if len(entry["parts"]) == 1:
                return  # said whole: nothing to add to the row
        entry["meta"].update(spoken_part=" ".join(entry["parts"]), truncated=remainder)
        self.port.shaped(entry["meta"], entry["answer"])

    def read_stopped(self, event):
        """Assist stopped reading an answer on: the rest stays unsaid."""
        entry = self.answers.pop(event.get("call_id"), None)
        if entry is None:
            return
        reason = event.get("reason") or "stopped"
        if reason not in READ_ON_STOPS and len(entry["parts"]) > 1:
            entry["parts"].pop()  # that part's inject never played
        entry["meta"].update(spoken_part=" ".join(entry["parts"]), truncated=True, read_stopped=reason)
        self.port.shaped(entry["meta"], entry["answer"])

    def wrap(self, query, context):
        return wrap_request(self.port.context, query, context["profile"])

    async def ask(self, request):
        meta = self.calls.pop(request.call_id, {})
        meta.update(self.port.scope(), call_id=request.call_id, utterance_id=request.utterance_id)
        if meta.get("origin") == "handover" and request.utterance_id in self.requests:
            meta["request"] = self.requests.pop(request.utterance_id)
        if request.utterance_id in self.restarts:
            meta["restart_of"] = self.restarts.pop(request.utterance_id)
        self.asking[request.call_id] = meta
        try:
            answer = await self.dispatch(request.query, meta)
        finally:
            # Kept a while: a cancel or a steer restart can land just after the ask returned.
            self.returned[request.call_id] = self.asking.pop(request.call_id, meta)
            while len(self.returned) > 32:
                del self.returned[next(iter(self.returned))]
        # A withheld answer logs no assist.result: the oldest entries go first.
        self.answers[request.call_id] = dict(meta=meta, answer=answer, parts=[])
        while len(self.answers) > MAX_PENDING_RESULTS:
            del self.answers[next(iter(self.answers))]
        return answer

    def steer(self, request, text):
        """Assist ``on_steer``: always False, so Assist withdraws the running hand-over
        (``cancel``) and asks again with the change. True would promise that the ONE
        answer for this call reflects the change, and the bridge cannot know that: the
        agent folds a mid-turn steer into the running turn only while it still runs
        tools; one arriving after its last tool batch runs as a separate next turn,
        whose answer is not attributed to this request, and nothing on the stream says
        which happened. The change is kept on the withdrawn row (``steered``)."""
        meta = self.handover(request.call_id)
        if meta is not None:
            meta.setdefault("steered", []).append(text)
        logging.info("[assist] steer call=%s: asking again with the change", request.call_id)
        return False

    def cancel(self, request):
        """Assist ``on_cancel``: stop the agent's turn for this hand-over and mark its
        row ``cancelled``. Does not wait; the hand-over's own ask ends once the agent
        has stopped, and Assist drops whatever it returns."""
        cid = request.call_id
        meta = self.asking.get(cid)
        if meta is not None:
            meta["cancelled"] = True
            self.port.cancel_agent(meta)
        elif cid in self.returned:
            # Its answer came back while Assist was withdrawing it (Assist drops it): nothing
            # to stop, but the row is a withdrawn hand-over, not an unspoken answer.
            meta = self.returned[cid]
            meta["cancelled"] = True
            entry = self.answers.pop(cid, None)
            self.port.withdrawn(meta, entry["answer"] if entry else "")

    def handover(self, call_id):
        """The row meta of a hand-over still asking or recently returned."""
        return self.asking.get(call_id) or self.returned.get(call_id)

    async def dispatch(self, query, meta):
        reply = await self.port.request_agent(query, meta, wrapped=True)
        if not reply.ok:
            raise RuntimeError("Agent unavailable")
        return reply.text

    async def complete(self, messages, **kwargs):
        # The stateless relay has no calendar or tools. Route Sage's own
        # answer-check request to the connected agent for access to records.
        if kwargs.get("options", {}).get("parley_check"):
            note = json.loads(messages[-1]["content"])
            cid = note["task_id"]
            check = self.checks[cid]
            meta = dict(self.port.scope(), kind="check", call_id=cid, reply_id=cid.removeprefix("check_"),
                        utterance_id=check["utterance_id"], request=check["query"], voicedAnswer=check["answer"])
            prompt = self.wrap(note["query"], {"profile": self.assist.profile})
            answer = await self.dispatch(prompt, meta)
            check["result"] = meta, answer
            return Completion(answer)
        if kwargs.get("timeout_s") is not None:
            kwargs["options"] = {**(kwargs.get("options") or {}), "timeout": kwargs["timeout_s"]}
        return await self.relay.complete(messages, **kwargs)
