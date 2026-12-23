"""Per-connection Sage policy. Only function_call_arguments.done dispatches work."""
import asyncio
import json
import logging
import os
import re

from sage_assist import Assist, Completion, ExternalTranscripts, OpenAICompatibleDecider, Profile

from live_stt import Transcriber


def hosted_request(meta):
    # Hosted checks have no structured kind/verdict on the Sage wire.
    match = re.search(r'The voice model has already answered the person:\s*["“](.+?)["”]\.?\s*(?:Write two lines.*)?$', meta["request"], re.S | re.I)
    if match:
        meta.update(kind="check", voicedAnswer=match[1], request=meta["request"][:match.start()].strip())


async def complete(agent, meta, answer, verdict=None, correction=""):
    if not meta.get("user_message_id"):
        return
    if meta["kind"] == "check" and verdict is None:
        answer_body, _, last = answer.strip().rpartition("\n")
        if re.fullmatch(r"confirmed\W*", last.strip(), re.I):
            verdict = "confirmed"
        elif last.lower().startswith(("actually,", "not quite,")):
            verdict, correction = "corrected", last.strip()
        if verdict:
            answer = answer_body.strip()
    update = dict(meta, answer=answer)
    if verdict in ("confirmed", "corrected"):
        update["verdict"] = dict(kind=verdict, correction=correction)
    await agent.append_spoken({"completion": update})


def profile(session):
    extra = session.peer.extra
    name = extra.get("agent_label", session.config.meeting or "")
    if not name.strip():
        return None
    owner = os.getenv("PARLEY_OWNER_LABEL", "").strip()
    return Profile(agent=dict(name=name[:64], aliases=extra.get("agentAliases", [])),
                   user=dict(name=owner[:64]) if owner else {},
                   abilities=extra.get("agentAbout", ""), context="meeting" if session.config.meeting else "call")


def public_result(text, *, user_name):
    from live_voice import meeting_public, spoken
    if re.search(r"\bPRIVATE:", text, re.I):
        text = meeting_public(text, fallback="") + f"\nI've put the details on {user_name}'s screen."
    return spoken(text.strip())


def audit_mode():
    """PARLEY_LIVE_AUDIT: separate (default) | shadow | merged."""
    mode = (os.getenv("PARLEY_LIVE_AUDIT") or "separate").strip().lower()
    return mode if mode in ("separate", "shadow", "merged") else "separate"


def wrap_request(session, query, identity):
    from live_voice import MEETING_PREAMBLE
    prefix = MEETING_PREAMBLE if session.config.meeting else ""
    if url := session.peer.extra.get("meeting_url"):
        prefix += f"[Capture {url.split('/')[-2]}. Live transcript: GET {url}]\n"
    if identity:
        prefix += f"[{', '.join(identity.names)} refers to you, the agent.]\n"
    return prefix + query


class BridgeLink:
    """LiveSession owns the socket and feeds this ordered, per-generation link."""

    profile_receipts = True

    def __init__(self, session):
        self.session = session
        self.incoming = asyncio.Queue(128)
        self.source = ExternalTranscripts()
        self.calls = {}
        self.checks = {}
        self.requests = {}
        url = os.getenv("PARLEY_PLATFORM_URL", "").rstrip("/")
        token = os.getenv("PARLEY_PLATFORM_TOKEN")
        url = os.getenv("PARLEY_LIVE_DECIDER_URL") or (url + "/v1/llm" if url else "")
        model = os.getenv("PARLEY_LIVE_DECIDER_MODEL") or "hermes"
        self.relay = OpenAICompatibleDecider(url, model, token, {"reasoning_effort": "none"})
        p = profile(session)
        names = None if session.config.meeting else ()
        if session.config.meeting and not p:
            names = ("Agent",)
        self.stt = Transcriber(self, session.stt_spec, list(p.names if p else ()))
        self.assist = Assist(
            self, self.source, self if url and token else None, profile=p, names=names,
            check_options={"parley_check": True}, agent=None if session.config.off_record else self.ask, result_filter=public_result,
            request_wrapper=self.wrap, on_decision=self.decision, log=self.log,
            on_utterance=self.stt.event, on_event=self.sync_names,
            # In a meeting the supervisor judges whether a turn is meant for the agent; the wake name
            # is a sure trigger, not the only one (his direction, 2026-12-22: let the model tell
            # "talking to it" from "talking to each other" before adding hard rules).
            judged_address=bool(session.config.meeting),
            # The one-call audit that replaces supervisor + check + backend. "shadow" acts on the
            # current path and only logs what the merged audit would have done, for comparison.
            audit=audit_mode(),
        )
        self.assist.observe_context(session._seed_lines)
        self.reader = asyncio.create_task(self.assist.run())

    async def sync_names(self, event):
        if event["type"] == "session.updated":
            self.assist.wake_enabled = self.assist.speak != "always"
            p = self.assist.profile
            names = list(p.names) if p else []
            if self.session.config.meeting:
                self.assist.names = tuple(names) or ("Agent",)
            if names != self.stt.names and self.stt.task:
                self.stt.restart(names)

    async def events(self):
        while True:
            yield await self.incoming.get()

    async def send(self, event):
        if event["type"] == "sage.quiet":
            self.session.quiet = event["on"]
        if event["type"] != "sage.playback" and (event["type"].startswith("sage.") or event["type"] == "response.create"):
            self.session.commands[event["event_id"]] = event, {}
        if not await self.session._send(event):
            raise ConnectionError("Live session closed")

    async def aclose(self):
        tasks = [self.reader] + ([self.stt.task] if self.stt.task else [])
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def decision(self, event):
        uid = event["utterance_id"]
        logging.info("[assist] %s (%s) utterance=%s", event["decision"], event["reason"], uid)
        if event["decision"] == "delegate":
            self.requests[uid] = event["query"]
            if len(self.requests) > 128:
                del self.requests[next(iter(self.requests))]

    def log(self, event):
        kind = event["type"]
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
            self.session._on_transcript("user", dict(item_id=event["utterance_id"], transcript=event["text"]), final=True)
        elif kind == "assist.error":
            logging.warning("[assist] %s", event.get("error"))
        elif kind == "assist.check_started":
            self.checks[event["call_id"]] = event
        elif kind == "assist.check":
            check = self.checks.pop(event["call_id"], {})
            if "result" in check:
                meta, answer = check["result"]
                verdict = "confirmed" if event["confirmed"] else "corrected" if event["correction"] else "unknown"
                self.session.save_completion(meta, answer, verdict, event["correction"])

    def wrap(self, query, context):
        return wrap_request(self.session, query, context["profile"])

    async def ask(self, request):
        meta = self.calls.pop(request.call_id, {})
        meta.update(self.session.scope(), call_id=request.call_id, utterance_id=request.utterance_id)
        if meta.get("origin") == "handover" and request.utterance_id in self.requests:
            meta["request"] = self.requests.pop(request.utterance_id)
        return await self.dispatch(request.query, meta)

    async def dispatch(self, query, meta):
        reply = await self.session.request_agent(query, meta, wrapped=True)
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
            meta = dict(self.session.scope(), kind="check", call_id=cid, reply_id=cid.removeprefix("check_"),
                        utterance_id=check["utterance_id"], request=check["query"], voicedAnswer=check["answer"])
            prompt = self.wrap(note["query"], {"profile": self.assist.profile})
            answer = await self.dispatch(prompt, meta)
            check["result"] = meta, answer
            return Completion(answer)
        if kwargs.get("timeout_s") is not None:
            kwargs["options"] = {**(kwargs.get("options") or {}), "timeout": kwargs["timeout_s"]}
        return await self.relay.complete(messages, **kwargs)


def configure_profile(peer, payload):
    offset = payload.get("recorder_ms")
    if isinstance(offset, int) and 0 <= offset < 2**53:
        peer.extra.setdefault("recorder_ms", offset)
    if payload.get("meetingAgentSpeak") in ("free", "addressed"):
        peer.extra["meetingAgentSpeak"] = payload["meetingAgentSpeak"]
    name = payload.get("agentLabel")
    if isinstance(name, str):
        peer.extra["agent_label"] = name.strip()[:64]
    aliases = payload.get("agentAliases")
    if isinstance(aliases, list):
        peer.extra["agentAliases"] = [n.strip()[:64] for n in aliases[:8] if isinstance(n, str) and n.strip()]
    about = payload.get("agentAbout")
    if isinstance(about, str):
        peer.extra["agentAbout"] = about.strip()[:1000]


async def update_profile(session, payload):
    old = profile(session)
    mode = session.peer.extra.get("meetingAgentSpeak", "addressed")
    configure_profile(session.peer, payload)
    p = profile(session)
    if session.config.meeting and (not session.sage2 or mode != session.peer.extra.get("meetingAgentSpeak", "addressed")):
        options = session._meeting_options()
        if session.sage2 and session.client:
            options = {"speak": session.meeting_speak()}
        await session._send(dict(type="session.update", session=dict(sage=options)))
    if old == p:
        return
    if not p:
        if session.link:
            session.link.assist.profile = None
            session.link.assist.names = ("Agent",) if session.config.meeting else ()
            if session.link.stt.task:
                session.link.stt.restart([])
        sage = {"profile": None}
        if session.config.meeting and not session.client:
            sage["names"] = ["Agent"]
        if session.sage2:
            await session._send(dict(type="session.update", session=dict(sage=sage)))
        return
    if session.link:
        await session.link.assist.update_profile(p)
    elif session.sage2:
        from dataclasses import asdict
        sage = {"profile": asdict(p)}
        if session.config.meeting:
            sage["names"] = list(p.names)
        await session._send(dict(type="session.update", session=dict(sage=sage)))
