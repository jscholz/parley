"""Hand-overs on a bench call, from the transport's trace. Pure.

For each request the call handed to the backend: what was asked, when the
answer came back, which replies spoke it (Sage marks a result reply with
``source.call_id``), how long from answer to speech, and the outcome under
the call's "one answer" rule: a question is answered by the model's own
completed reply or by one spoken hand-over result, never both.

    spoken once  one result reply played to the end, and no completed
                 model answer to the same utterance was played
    doubled      the result was played more than once, or a model reply
                 the library classifies as an answer was also played: to
                 the same utterance, or (while the hand-over was pending)
                 to an utterance nobody said (never submitted: echo or a
                 line the bridge dropped)
    cut          the result started playing but never completed
    expired      no result played and Sage expired/cancelled/rejected the
                 hand-over command
    missing      answered, nothing played, no command evidence
    pending      the backend never answered within the scenario

It also counts what reached the chat through the stub proxy: completion
rows carrying the full answer (expected exactly once per hand-over) and
capture lines that contain it.
"""
from collections import Counter

FAILED_COMMAND = ("expired", "cancelled", "rejected")


def _norm(text):
    return " ".join((text or "").split()).strip().lower()


def summarize(trace, result, rows, answer, classify=None):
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
    sent = [dict(t=round(e["t"], 3), sent=e.get("sent"), **e["command"]) for e in trace if e.get("type") == "command_sent"]
    dropped = {e.get("utterance_id"): e.get("reason") for e in trace if e.get("type") == "assist.dropped"}
    decisions = [e for e in trace if e.get("type") == "decision"]

    def played(rid):
        return round(completeness.get(rid, {}).get("played_seconds", 0), 3)

    def reply(d):
        rid = d.get("reply_id")
        return dict(reply_id=rid, t=round(d["t"], 3), reason=d.get("reason"), text=d.get("text"),
                    played_s=played(rid), generated_s=round(completeness.get(rid, {}).get("generated_seconds") or 0, 3))

    full = _norm(answer)
    handovers = []
    calls = [e for e in trace if e.get("type") == "call"]
    for call in calls:
        cid = call["call_id"]
        results = [reply(d) for d in dones if (d.get("source") or {}).get("call_id") == cid]
        uid = call.get("utterance_id") or next((d.get("utterance_id") for d in dones
                                                if (d.get("source") or {}).get("call_id") == cid), None)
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
        complete = [r for r in spoken if r["reason"] == "completed"]
        model_answer = [r for r in model + unsaid if r["reason"] == "completed" and r["played_s"] > 0
                        and r["kind"] in ("answer", "fabrication-risk") and (r["text"] or "").strip()]
        mine = [c for c in commands if c.get("call_id") == cid or (uid and c.get("utterance_id") == uid)]
        if len(spoken) > 1 or (spoken and model_answer):
            outcome = "doubled"
        elif len(complete) == 1:
            outcome = "spoken once"
        elif spoken:
            outcome = "cut"
        elif cid not in answered:
            outcome = "pending"
        elif any(c.get("status") in FAILED_COMMAND for c in mine) or any(f.get("utterance_id") == uid for f in failed):
            outcome = "expired"
        else:
            outcome = "missing"
        completions = [r for r in rows if r["kind"] == "completion" and r.get("call_id") == cid]
        handovers.append(dict(
            call_id=cid, utterance_id=uid, utterance=said.get(uid), asked=call.get("query"),
            asked_t=round(call["t"], 3), answered_t=round(answered[cid], 3) if cid in answered else None,
            answer_to_speech_s=None if to_spoken.get(cid) is None else round(to_spoken[cid], 3),
            outcome=outcome, results=results, model_replies=model, unsaid_turn_replies=unsaid,
            result_says_answer=any(full and full in _norm(r["text"]) for r in spoken),
            commands_sent=[c for c in sent if c.get("utterance_id") == uid], commands=mine,
            decisions=[dict(t=round(d["t"], 3), decision=d.get("decision"), reason=d.get("reason"),
                            query=d.get("query")) for d in decisions if d.get("utterance_id") == uid],
            messages=sum(r["kind"] == "message" and r.get("call_id") == cid for r in rows),
            completions=len(completions),
            completions_with_full_answer=sum(_norm(r.get("text")) == full for r in completions),
            capture_lines_with_answer=sum(r["kind"] == "capture_line" and full and full in _norm(r.get("text"))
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
    return dict(count=len(handovers), outcomes=dict(Counter(h["outcome"] for h in handovers)),
                handovers=handovers, decided_not_asked=uncalled, commands=commands, commands_sent=sent,
                handover_failed=[dict(t=round(f["t"], 3), utterance_id=f.get("utterance_id"),
                                      status=f.get("status"), reason=f.get("reason")) for f in failed])
