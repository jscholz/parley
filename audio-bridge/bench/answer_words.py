"""Does a spoken reply say the scripted backend answer? Pure; no Sage.

The voice model reads the agent's answer aloud, so the words it produces differ
from the written answer in form, not in content: "2:30 p.m." for "half past two
in the afternoon", digits for number words, punctuation and case. A reply that
finished a sentence of its own instead ("p.m. on Thursday.") must not count.

1. Both texts are normalised to tokens: lower case, no punctuation, number words
   as digits ("twenty five" -> 25), and every time of day as one canonical token
   (``says``: "2:30 p.m.", "2: 30 pm", "two thirty p.m.", "half past two in the
   afternoon", "14:30" are all 2:30 pm; "at three o'clock" is 3:00 with no half
   of the day; "noon" is 12:00 pm). "from ten to four" is a range, not 3:50.
2. A long answer is read in parts (whole sentences within a word budget), so the
   reply is compared with the answer's leading sentences, the prefix that fits
   it best. The note Assist adds when it leaves something out is ignored.
3. Facts decide when there are any: the times, numbers and day or month names of
   that prefix must all
   be in the reply, and the reply may name no time or number the answer does not
   (a time without a half of the day matches either half). Missing or different
   facts = not the answer; all facts present = the answer.
4. Only when the answer has no facts, the content-word overlap decides: the F1 of
   the reply's and the prefix's content words (stop words left out) must reach
   ``THRESHOLD``.

``THRESHOLD`` = 0.6, chosen from the recorded bench runs of 2027-01-01
(/tmp/parley-bench/bps): every good run scores 1.0; the one bad run ("p.m. on
Thursday." for "Your dentist appointment is on Thursday at half past two in the
afternoon.") scores 0.4. 0.6 sits between them with room for a paraphrase that
keeps most content words; the score is reported either way.
"""
import re
from dataclasses import dataclass

THRESHOLD = 0.6
# live_assist.TRUNCATED_NOTE: said where Assist left part of an answer out.
NOTES = ("the rest is in the chat",)

_UNITS = {w: i for i, w in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen "
    "sixteen seventeen eighteen nineteen".split())}
_TENS = {w: 10 * i for i, w in enumerate("_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()) if w != "_"}
_ORDINALS = {"first": 1, "second": 2, "third": 3, "fourth": 4, "fifth": 5, "sixth": 6, "seventh": 7, "eighth": 8,
             "ninth": 9, "tenth": 10, "eleventh": 11, "twelfth": 12}
STOP = frozenset("""a an the is are was were be been being to of in on at for and or it its it's this that these those
your my you i we they he she with from by as so do does did have has had will would can could should there their our
me us them his her what which who when where how about just also then than but if into up out okay ok sure well yes
here now""".split())
_PM = ("afternoon", "evening", "night", "tonight")


@dataclass(frozen=True)
class Time:
    """A time of day: ``hour`` 1-12, ``minute``, ``half`` "am" / "pm" / None (not said)."""
    hour: int
    minute: int
    half: str | None

    def __str__(self):
        return f"{self.hour}:{self.minute:02d}{self.half or ''}"

    def same(self, other):
        if (self.hour, self.minute) != (other.hour, other.minute):
            return False
        return self.half is None or other.half is None or self.half == other.half


def _time(hour, minute, half):
    if not (0 <= minute < 60) or not (0 <= hour <= 23):
        return None
    if hour == 0:
        hour, half = 12, "am"
    elif hour > 12:
        hour, half = hour - 12, "pm"
    elif hour == 12 and half is None and minute == 0:
        half = None
    return Time(hour, minute, half)


def _raw_tokens(text):
    text = (text or "").lower().replace("’", "'").replace("‘", "'")
    # a.m. / p.m. in their written forms, before punctuation goes.
    text = re.sub(r"\b([ap])\s*\.?\s*m\b\.?", lambda m: f" {m.group(1)}m ", text)
    text = re.sub(r"(\d)\s*:\s*(\d\d)\b", r"\1:\2", text)          # "2: 30" -> "2:30"
    text = re.sub(r"\b(\d+)(st|nd|rd|th)\b", r"\1", text)           # "3rd" -> "3"
    text = re.sub(r"o'\s*clock", " oclock ", text)
    text = text.replace("-", " ")
    return re.findall(r"\d+:\d\d|\d+|[a-z']+", text)


def _numbers(tokens):
    """Number words as ints ("twenty five" -> 25); other tokens unchanged."""
    out, i = [], 0
    while i < len(tokens):
        w = tokens[i]
        if w in _TENS:
            n = _TENS[w]
            if i + 1 < len(tokens) and tokens[i + 1] in _UNITS and 0 < _UNITS[tokens[i + 1]] < 10:
                n += _UNITS[tokens[i + 1]]
                i += 1
            out.append(n)
        elif w in _UNITS:
            out.append(_UNITS[w])
        elif w in _ORDINALS:
            out.append(_ORDINALS[w])
        elif w.isdigit():
            out.append(int(w))
        else:
            out.append(w)
        i += 1
    return out


def _half_after(tokens, j):
    """(am/pm/None, tokens consumed) for what follows a time: "am", "pm", "in the morning", ..."""
    t = tokens[j:j + 3]
    if t[:1] in (["am"], ["pm"]):
        return t[0], 1
    if t[:2] == ["in", "the"] and len(t) == 3:
        if t[2] == "morning":
            return "am", 3
        if t[2] in _PM:
            return "pm", 3
    if t[:2] == ["at", "night"]:
        return "pm", 2
    if t[:1] == ["tonight"]:
        return "pm", 1
    return None, 0


def tokens(text):
    """Normalised tokens of ``text``: words, ints, and ``Time`` for each time of day."""
    toks = _numbers(_raw_tokens(text))
    out, i = [], 0
    is_int = lambda x: isinstance(x, int)
    while i < len(toks):
        w, nxt = toks[i], toks[i + 1] if i + 1 < len(toks) else None
        prev = out[-1] if out else None
        found = None  # (hour, minute, consumed)
        if isinstance(w, str) and re.fullmatch(r"\d+:\d\d", w):
            h, m = map(int, w.split(":"))
            found = (h, m, 1)
        elif w in ("noon", "midday"):
            out.append(Time(12, 0, "pm"))
            i += 1
            continue
        elif w == "midnight":
            out.append(Time(12, 0, "am"))
            i += 1
            continue
        elif w in ("half", "quarter") or (is_int(w) and nxt in ("past", "to", "minutes")):
            minute = 30 if w == "half" else 15 if w == "quarter" else w
            j = i + 1 + (nxt == "minutes")
            rel = toks[j] if j < len(toks) else None
            hour = toks[j + 1] if j + 1 < len(toks) else None
            ranged = prev in ("from", "between")  # "from ten to four": a range of hours
            if rel in ("past", "after") and is_int(hour) and 1 <= hour <= 12 and is_int(minute) and minute < 60:
                found = (hour, minute, j + 2 - i)
            elif rel == "to" and is_int(hour) and 1 <= hour <= 12 and is_int(minute) and 0 < minute < 60 and not ranged:
                found = ((hour - 2) % 12 + 1, 60 - minute, j + 2 - i)
        elif is_int(w) and 1 <= w <= 12:
            if nxt == "oclock":
                found = (w, 0, 2)
            elif nxt in ("am", "pm"):
                found = (w, 0, 1)
            elif is_int(nxt) and 10 <= nxt < 60 and (prev == "at" or _half_after(toks, i + 2)[0]):
                found = (w, nxt, 2)          # "two thirty p.m.", "at two thirty"
            elif nxt == "oh" and i + 2 < len(toks) and is_int(toks[i + 2]) and toks[i + 2] < 10:
                found = (w, toks[i + 2], 3)  # "two oh five"
            elif prev in ("at", "by", "until", "till", "around"):
                found = (w, 0, 1)            # "at three", "at 3"
        if found:
            hour, minute, used = found
            half, more = _half_after(toks, i + used)
            t = _time(hour, minute, half)
            if t:
                out.append(t)
                i += used + more
                continue
        out.append(w)
        i += 1
    return out


def _strip_notes(text):
    for note in NOTES:
        text = re.sub(re.escape(note) + r"[.!]?", " ", text or "", flags=re.I)
    return text


DATES = frozenset("""monday tuesday wednesday thursday friday saturday sunday today tomorrow yesterday january
february march april june july august september october november december""".split())


def _facts(toks):
    """Times, numbers and day or month names: what a wrong answer gets wrong."""
    return [t for t in toks if isinstance(t, (Time, int)) or t in DATES]


def _content(toks):
    out = []
    for t in toks:
        if isinstance(t, Time):
            out.append(str(t.hour) + ":" + f"{t.minute:02d}")
        elif isinstance(t, int):
            out.append(str(t))
        elif t not in STOP and t not in ("am", "pm", "oclock"):
            out.append(t)
    return out


def _f1(heard, expected):
    if not heard or not expected:
        return 0.0
    pool = list(expected)
    common = 0
    for w in heard:
        if w in pool:
            pool.remove(w)
            common += 1
    if not common:
        return 0.0
    precision, recall = common / len(heard), common / len(expected)
    return 2 * precision * recall / (precision + recall)


def _has(facts, fact):
    return any(fact.same(f) if isinstance(fact, Time) and isinstance(f, Time) else fact == f for f in facts)


def sentences(text):
    """The answer's sentences, in order (a split after . ! ? before a capital or a digit)."""
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"“])", (text or "").strip())
    return [p for p in parts if p.strip()]


def compare(answer, heard, threshold=THRESHOLD):
    """dict(match: bool | None, score: float, rule: str, prefix: str). ``match`` is None
    when there is no scripted answer to compare with."""
    if not (answer or "").strip():
        return dict(match=None, score=0.0, rule="no answer", prefix="")
    said = tokens(_strip_notes(heard))
    if not _content(said) and not _facts(said):
        return dict(match=False, score=0.0, rule="nothing said", prefix="")
    parts = sentences(_strip_notes(answer))
    best = None
    for k in range(1, len(parts) + 1):
        prefix = " ".join(parts[:k])
        score = _f1(_content(said), _content(tokens(prefix)))
        if best is None or score > best[0]:
            best = (score, prefix)
    score, prefix = best
    facts, heard_facts = _facts(tokens(prefix)), _facts(said)
    score = round(score, 3)
    if facts:
        missing = [str(f) for f in facts if not _has(heard_facts, f)]
        extra = [str(f) for f in heard_facts if not _has(facts, f)]
        if missing:
            return dict(match=False, score=score, rule="missing " + ", ".join(missing), prefix=prefix)
        if extra:
            return dict(match=False, score=score, rule="different " + ", ".join(extra), prefix=prefix)
        return dict(match=True, score=score, rule="facts", prefix=prefix)
    return dict(match=score >= threshold, score=score, rule=f"overlap {'>=' if score >= threshold else '<'} {threshold}",
                prefix=prefix)
