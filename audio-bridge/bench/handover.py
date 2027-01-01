"""Hand-overs on a bench call, from the transport's trace. Pure.

Design: every hand-over goes to the backend, and the voice model may already
have answered in its own words. When the backend's answer comes back it is
either SPOKEN (admitted: Sage marks the result reply with ``source.call_id``)
or WITHHELD because the voice already said the same thing (Sage records a
``decision`` of ``confirmed`` / ``backend_agrees`` carrying the call_id and
abandons the call). For personal-data requests the voice does not answer
itself and the backend answer is simply spoken once.

For each hand-over: what was asked, when the answer came back, which replies
spoke it, how long from answer to speech, and the outcome:

    spoken once               one result reply played to the end, said
                              the backend answer (answer_words.compare:
                              its words, not just its source), and the
                              model did not also give an answer after the
                              result started playing                    ok
    wrong words spoken        one result reply played to the end but its
                              words are not the backend answer (the model
                              finished a sentence of its own instead)   FAIL
    withheld (voice agreed)   no result played and Sage recorded
                              backend_agrees for the call: the voice's own
                              earlier answer stands                     ok
    spoken more than once     more than one result reply was played     FAIL
    voice repeated the answer a result was played AND a model reply the
                              library classifies as an answer played after
                              the result began: to the same utterance, or
                              to an utterance nobody said (never submitted:
                              echo or a line the bridge dropped)        FAIL
    cut                       the result started playing but never
                              completed                                 FAIL
    cancelled                 the bridge withdrew the call (the user
                              took it back, or changed it and it was
                              asked again) and nothing of it played     ok
    spoken after cancel       withdrawn, yet a result for it played     FAIL
    lost                      answered, nothing played, no agreement    FAIL
                              (whatever Sage did with the command)
    pending                   the backend never answered in the scenario FAIL

A result reply is a ``sage.reply.done`` whose ``source`` names the call: ``result``
+ ``call_id``, or ``inject`` + ``command_id`` of a ``sage.inject`` the bridge sent
with that ``call_id`` (Assist delivers a personal request's answer that way after
it stopped the voice's own reply). Read-on parts are injects without a call id and
are not result replies.

A reply Assist stopped (decision ``silenced``, reason ``personal-request``: the
voice began to answer a personal request by itself) is not an interruption. It is
listed under ``silenced`` with the seconds of it that played and its text, and its
cut is not a false interrupt (``mark_silenced_cuts``).

A model answer played BEFORE the result is never a double: that is the voice
answering in its own words, which the design allows. Limit: the evidence is
reply text classified by ``classify_reply``, so a model answer after the
result that is a clarification the classifier calls "answer" is reported as a
repeat; the bench cannot tell a contradictory answer from a duplicate one.
Reply times are completion times, so "after the result began" is
``t - played_seconds`` of the first result reply.

Withdrawn means, for that call_id: the assist decision ``cancel``; or
``steer`` followed by ``delegate`` / ``steer_restart`` (the declined steer:
the call is cancelled and asked again under a new call id, which is its own
hand-over); or a ``sage.cancel`` command for it that is not the withheld
path's (``backend_agrees`` also cancels the call). These decisions belong to
the utterance that withdrew the call, so they are matched by call_id.

A run that ends before an answer could be spoken stays "lost": on the
recorded runs speech starts a median 0.3 s after the answer, so an answer
that arrived even a second before the end could have been spoken, and the
trace cannot tell that apart from a lost one.

It also counts what reached the chat through the stub proxy: completion
rows carrying the full answer and capture lines that contain it. A spoken
result must have exactly one such completion row; a withheld one at most one
(the backend answer is still recorded in the chat, but need not be spoken).
"""
from collections import Counter

from bench.answer_words import compare

OK_OUTCOMES = ("spoken once", "withheld (voice agreed)", "cancelled")


def _sent_commands(trace):
    return [dict(t=round(e["t"], 3), sent=e.get("sent"), **e["command"]) for e in trace if e.get("type") == "command_sent"]


def answer_injects(trace):
    """inject event id -> call id, for every ``sage.inject`` the bridge sent with a call id."""
    return {c["event_id"]: c["call_id"] for c in _sent_commands(trace)
            if c.get("type") == "sage.inject" and c.get("call_id") and c.get("event_id")}


def speaks_call(done, cid, injects):
    """Whether a reply.done is a reply that reads call ``cid``'s answer."""
    source = done.get("source") or {}
    if source.get("call_id") == cid:
        return True
    return source.get("kind") == "inject" and injects.get(source.get("command_id")) == cid


def silenced_replies(trace, result):
    """The replies Assist stopped (decision ``silenced``), in order: which, for which
    utterance, how much of it played, what it had said."""
    completeness = result.get("reply_completeness", {})
    dones = {e.get("reply_id"): e for e in trace if e.get("type") == "sage.reply.done"}
    out, seen = [], set()
    for d in trace:
        rid = d.get("reply_id")
        if d.get("type") != "decision" or d.get("decision") != "silenced" or not rid or rid in seen:
            continue
        seen.add(rid)
        done = dones.get(rid, {})
        reply = completeness.get(rid, {})
        out.append(dict(reply_id=rid, utterance_id=d.get("utterance_id"), t=round(d["t"], 3),
                        played_s=round(reply.get("played_seconds") or 0, 3),
                        text=done.get("text") if done.get("text") is not None else reply.get("transcript", ""),
                        reason=done.get("reason"), cause=done.get("cause")))
    return out


def mark_silenced_cuts(trace, cuts, result=None):
    """Mark the cuts (the runner's ``cuts``: each ``cleared`` playback) that ended a reply
    Assist stopped: ``silenced`` True, ``false`` False, with its ``reply_id``. Changes
    ``cuts`` in place and returns how many it marked. A cut is matched to the trace's
    ``cleared`` event at its time; one that names no reply (nothing of it had played)
    belongs to a silenced reply that the server ended (cause ``sage_cancel``) just before."""
    silenced = {s["reply_id"] for s in silenced_replies(trace, result or {})}
    if not silenced:
        return 0
    cleared = [e for e in trace if e.get("type") == "cleared"]
    stopped = [e for e in trace if e.get("type") == "sage.reply.done" and e.get("reply_id") in silenced
               and e.get("cause") == "sage_cancel"]
    marked = 0
    for cut in cuts:
        t = cut.get("time")
        if t is None:
            continue
        near = min(cleared, key=lambda e: abs(e["t"] - t), default=None)
        rid = near.get("reply_id") if near is not None and abs(near["t"] - t) < 0.05 else None
        if rid is None:
            rid = next((e["reply_id"] for e in stopped if t - 0.5 <= e["t"] <= t + 0.05), None)
        if rid in silenced:
            cut.update(silenced=True, false=False, reply_id=rid)
            marked += 1
    return marked


def withdrawn(cid, decisions, sent):
    """When the bridge withdrew call ``cid`` (see the module docstring), or None."""
    times = [d["t"] for d in decisions if d.get("call_id") == cid and d.get("decision") == "cancel"]
    steered = [d["t"] for d in decisions if d.get("call_id") == cid and d.get("decision") == "steer"]
    times += [d["t"] for d in decisions if d.get("call_id") == cid and d.get("decision") == "delegate"
              and d.get("reason") == "steer_restart" and any(t <= d["t"] for t in steered)]
    times += [c["t"] for c in sent if c.get("type") == "sage.cancel" and c.get("target") == cid]
    return min(times, default=None)


def answer_for(agent, query):
    """The scripted backend answer for a request: the first ``agent.answers``
    entry whose ``match`` occurs in the query, else ``agent.answer`` (the
    rule the sage_bench runner applies)."""
    agent = agent or {}
    for a in agent.get("answers", ()):
        if a["match"].lower() in (query or "").lower():
            return a["answer"]
    return agent.get("answer", "")


def _norm(text):
    return " ".join((text or "").split()).strip().lower()


def _rows_of(completions):
    """The last write of each hand-over row (one per user_message_id; a write without one stands alone)."""
    last = {}
    for n, r in enumerate(completions):
        last[r.get("user_message_id") or n] = r
    return list(last.values())


def summarize(trace, result, rows, answer, classify=None, agent=None):
    if classify is None:
        from sage_assist.supervisor import classify_reply as classify
    completeness = result.get("reply_completeness", {})
    to_spoken = result.get("handover_to_spoken", {})
    said = {e["utterance_id"]: e.get("text") for e in trace if e.get("type") == "submitted"}
    answered = {e["call_id"]: e["t"] for e in trace if e.get("type") == "delegation_end"}
    dones = [e for e in trace if e.get("type") == "sage.reply.done"]
    commands = [dict(t=round(e["t"], 3), **{k: e.get(k) for k in ("id", "status", "reason", "call_id", "reply_id",
                                                                    "utterance_id", "command")})
                for e in trace if e.get("type") == "sage.command"]
    failed = [e for e in trace if e.get("type") == "assist.handover_failed"]
    sent = _sent_commands(trace)
    injects = answer_injects(trace)
    starts = {}
    for e in trace:
        if e.get("type") == "reply_start":
            starts.setdefault(e.get("reply_id"), e["t"])
    dropped = {e.get("utterance_id"): e.get("reason") for e in trace if e.get("type") == "assist.dropped"}
    decisions = [e for e in trace if e.get("type") == "decision"]
    silenced = silenced_replies(trace, result)
    joined = {}  # utterance -> the held utterances it continued (a paused request's silenced reply is its own)
    for d in decisions:
        if d.get("decision") == "joined" and d.get("held_utterance_id"):
            joined.setdefault(d.get("utterance_id"), set()).add(d["held_utterance_id"])

    def played(rid):
        return round(completeness.get(rid, {}).get("played_seconds", 0), 3)

    def reply(d):
        rid = d.get("reply_id")
        out = dict(reply_id=rid, t=round(d["t"], 3), reason=d.get("reason"), text=d.get("text"),
                   played_s=played(rid), generated_s=round(completeness.get(rid, {}).get("generated_seconds") or 0, 3))
        if (d.get("source") or {}).get("kind") in ("result", "inject"):
            out["via"] = d["source"]["kind"]
        return out

    handovers = []
    calls = [e for e in trace if e.get("type") == "call"]
    for call in calls:
        cid = call["call_id"]
        scripted = answer_for(agent, call.get("query")) if agent is not None else answer
        full = _norm(scripted)
        completions = [r for r in rows if r["kind"] == "completion" and r.get("call_id") == cid]
        # What the reply must say: the scenario's answer, else what the backend returned for the call.
        expected = scripted or next((r.get("text") for r in reversed(completions) if r.get("text")), "")
        results = [reply(d) for d in dones if speaks_call(d, cid, injects)]
        uid = call.get("utterance_id") or next((d.get("utterance_id") for d in dones
                                                if speaks_call(d, cid, injects)), None)
        model = []
        for d in dones:
            if d.get("utterance_id") == uid and uid and (d.get("source") or {}).get("kind") == "model":
                r = reply(d)
                r["kind"] = classify(r["text"] or "", said.get(uid) or "")
                model.append(r)
        decided = [d["t"] for d in decisions if d.get("utterance_id") == uid and d.get("decision") in ("delegate", "retry")]
        until = max([r["t"] for r in results] or [answered.get(cid, call["t"])])
        unsaid = []
        for d in dones:
            u = d.get("utterance_id")
            if (u and u not in said and (d.get("source") or {}).get("kind") == "model"
                    and min(decided or [call["t"]]) <= d["t"] <= until):
                r = reply(d)
                r.update(utterance_id=u, kind=classify(r["text"] or "", ""), dropped=dropped.get(u))
                unsaid.append(r)
        spoken = [r for r in results if r["played_s"] > 0]
        began = min((r["t"] - r["played_s"] for r in spoken), default=None)
        complete = [r for r in spoken if r["reason"] == "completed"]
        heard_reply = (complete or spoken or [None])[-1]
        heard = heard_reply["text"] if heard_reply else None
        words = compare(expected, heard) if heard_reply else None
        model_answer = [r for r in model + unsaid
                        if began is not None and r["t"] > began and r["reason"] == "completed" and r["played_s"] > 0
                        and r["kind"] in ("answer", "fabrication-risk") and (r["text"] or "").strip()]
        mine = [c for c in commands if c.get("call_id") == cid or (uid and c.get("utterance_id") == uid)]
        withheld = [d for d in decisions if d.get("decision") == "confirmed" and d.get("reason") == "backend_agrees"
                    and d.get("call_id") == cid]
        agreed = bool(withheld)
        cancelled_t = None if agreed else withdrawn(cid, decisions, sent)
        if spoken and cancelled_t is not None:
            outcome = "spoken after cancel"
        elif len(spoken) > 1:
            outcome = "spoken more than once"
        elif spoken and model_answer:
            outcome = "voice repeated the answer"
        elif len(complete) == 1:
            outcome = "wrong words spoken" if words["match"] is False else "spoken once"
        elif spoken:
            outcome = "cut"
        elif withheld:
            outcome = "withheld (voice agreed)"
        elif cancelled_t is not None:
            outcome = "cancelled"
        elif cid not in answered:
            outcome = "pending"
        else:
            outcome = "lost"
        to_speech = to_spoken.get(cid)
        if to_speech is None and spoken and cid in answered and spoken[0]["reply_id"] in starts:
            # The runner times only result replies (source.call_id); an inject reply from its first audio.
            to_speech = starts[spoken[0]["reply_id"]] - answered[cid]
        mine_silenced = [x for x in silenced if x["utterance_id"] == uid or x["utterance_id"] in joined.get(uid, ())]
        handovers.append(dict(
            call_id=cid, utterance_id=uid, utterance=said.get(uid), asked=call.get("query"),
            asked_t=round(call["t"], 3), answered_t=round(answered[cid], 3) if cid in answered else None,
            answer_to_speech_s=None if to_speech is None else round(to_speech, 3),
            outcome=outcome, heard=heard, expected=expected, words=words, silenced=mine_silenced, withheld=[dict(t=round(d["t"], 3), reason=d.get("reason")) for d in withheld],
            cancelled_t=None if cancelled_t is None else round(cancelled_t, 3),
            results=results, model_replies=model, unsaid_turn_replies=unsaid,
            result_says_answer=any(full and full in _norm(r["text"]) for r in spoken),
            commands_sent=[c for c in sent if c.get("utterance_id") == uid], commands=mine,
            decisions=[dict(t=round(d["t"], 3), decision=d.get("decision"), reason=d.get("reason"),
                            query=d.get("query")) for d in decisions if d.get("utterance_id") == uid],
            messages=sum(r["kind"] == "message" and r.get("call_id") == cid for r in rows),
            completions=len(completions),
            # Writes for one hand-over replace that row's live_ask (a read-on part rewrites it): count rows.
            completions_with_full_answer=sum(_norm(r.get("text")) == full for r in _rows_of(completions)),
            capture_lines_with_answer=sum(r["kind"] == "capture_line" and bool(full) and full in _norm(r.get("text"))
                                          for r in rows),
        ))
    asked_uids = {h["utterance_id"] for h in handovers}
    uncalled = []
    for d in decisions:
        uid = d.get("utterance_id")
        if d.get("decision") in ("delegate", "retry") and uid not in asked_uids:
            uncalled.append(dict(t=round(d["t"], 3), utterance_id=uid, utterance=said.get(uid),
                                 decision=d.get("decision"), reason=d.get("reason"), query=d.get("query"),
                                 then=[dict(t=round(x["t"], 3), decision=x.get("decision"), reason=x.get("reason"),
                                            reply_id=x.get("reply_id"))
                                       for x in decisions if x.get("utterance_id") == uid and x["t"] >= d["t"] and x is not d],
                                 commands_sent=[c for c in sent if c.get("utterance_id") == uid],
                                 commands=[c for c in commands if c.get("utterance_id") == uid]))
    for h in handovers:
        h["answer_reached_chat_once"] = h["completions_with_full_answer"] == 1
        n = h["completions_with_full_answer"]
        # A withdrawn call's answer may still reach the chat (the agent finished before the stop), never twice.
        h["chat_ok"] = n == 1 or (n == 0 and h["outcome"] in ("withheld (voice agreed)", "cancelled"))
        h["failed"] = h["outcome"] not in OK_OUTCOMES
    return dict(count=len(handovers), outcomes=dict(Counter(h["outcome"] for h in handovers)),
                handovers=handovers, silenced=silenced, decided_not_asked=uncalled, commands=commands, commands_sent=sent,
                handover_failed=[dict(t=round(f["t"], 3), utterance_id=f.get("utterance_id"),
                                      status=f.get("status"), reason=f.get("reason")) for f in failed])


def failures(summary):
    """The bench failures for a summary: a hand-over outcome outside OK_OUTCOMES, or the full
    answer not in the chat the right number of times (exactly once after a spoken result, one row or none after a withheld or cancelled one)."""
    out = []
    for h in summary["handovers"]:
        if h["failed"] and h["outcome"] == "wrong words spoken":
            out.append(f"hand-over {h['call_id']} wrong words spoken: heard {h['heard']!r}")
        elif h["failed"]:
            out.append(f"hand-over {h['call_id']} {h['outcome']}")
        if not h["chat_ok"]:
            out.append(f"hand-over {h['call_id']}: full answer in {h['completions_with_full_answer']} chat rows")
    return out
