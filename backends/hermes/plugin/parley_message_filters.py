"""Message filters — one place that decides whether an agent/gateway line
is conversation, a pulse, or noise (2026-11-19).

Background memory notices interrupted conversations. These are gateway
lifecycle notices hermes emits through the adapter's send() with the
``_interim_send`` marker — "👁️ Hindsight — recalled 55 memories",
"💾 Self-improvement review: Skill 'x' patched" — and until now Parley
had three separate pattern checks for such lines (the progress-heartbeat
pulse in the dispatcher, the /steer-injection predicate in parley_state,
nothing at all for the memory notices), each wired into a different
seam.

This module owns the rules; every seam asks it:

  * ``classify(text, role, metadata)`` → 'show' | 'pulse' | 'hide'
      - 'pulse': a working indicator (status envelope), never a bubble,
        never a push, never unread. The ⏳ heartbeat / lease-wait lines.
      - 'hide':  dropped before it reaches anything — no envelope, no
        bubble, no push, no unread, and skipped on every transcript
        read path (state.db rows and parley.db twins alike).
  * ``is_hidden_row(role, content, display_kind)`` — the read-path
    predicate for a STORED row: hermes' own ``display_kind='hidden'``
    (and ``'steer'``) verdict combined with the text rules. Every
    reader, unread, search, pins, the importer and the turn linker
    ask it (``is_hidden(text, role)`` is its text-only half).

A line can also be hidden by WHO put the message it belongs to
(``origin``, the turn's ``metadata.origin`` on /v1/responses): a
``live_cancel`` message is the ``/stop`` a live call sends for a hand-over
it withdrew (audio-bridge agent_turn.py). Neither that message nor the
agent's reply to it is conversation. A ``/stop`` the user types carries no
origin and is shown as before.

Rules are BUILT-IN (shipped here, matched as specifically as the real
lines allow) plus USER rules: regular expressions the user keeps in
``parley.message_filters`` (Settings → Notifications → Message filters).
A user rule hides assistant lines it matches anywhere in the text.

hermes' Discord adapter solves the same problem with a regex list plus a
``non_conversational`` metadata flag newer gateways set; the flag is
honoured here too, so a future hermes that marks its notices needs no
new pattern.
"""
from __future__ import annotations

import logging
import re
import threading
from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)

Action = str   # 'show' | 'pulse' | 'hide'
Role = str     # 'assistant' | 'user' | 'any'

MAX_USER_PATTERN_LEN = 200
MAX_USER_PATTERNS = 50


@dataclass(frozen=True)
class Rule:
    id: str
    pattern: "re.Pattern[str]"
    action: Action
    role: Role
    label: str
    source: str = "builtin"      # 'builtin' | 'user'

    def matches(self, text: str, role: Role) -> bool:
        if self.role != "any" and role != self.role:
            return False
        return bool(self.pattern.search(text))


def _rule(id_: str, pattern: str, action: Action, role: Role, label: str, flags: int = 0) -> Rule:
    return Rule(id=id_, pattern=re.compile(pattern, flags), action=action, role=role, label=label)


#: Whitespace plus the invisible format characters a model can paste into a
#: token (zero-width space/joiners, word joiner, BOM); hermes drops these
#: before matching its silence markers too.
_INVISIBLE = r"[\s\u200b\u200c\u200d\u2060\ufeff]*"


# ── Built-in rules ────────────────────────────────────────────────────
# Each pattern is pinned to the exact shape of a line seen in the field;
# tests carry the samples. Order matters only for the label reported.
BUILTIN_RULES: Tuple[Rule, ...] = (
    # Gateway progress pulse, every 15 s during a turn
    # ("⏳ Working — 3 min — iteration 4/60, terminal", "⏳ Still working… (3 min elapsed)")
    # and the cross-process lease wait ("⏳ Another Hermes process is using this
    # session; …", "⏳ Still waiting for the other Hermes process on this session (15s)...").
    _rule("progress-pulse",
          r"^\s*⏳\s*(Working|Still working|Still waiting|Another Hermes process)\b",
          "pulse", "assistant", "Progress and lease-wait pulses", re.IGNORECASE),
    # Memory recall indicator (hermes agent/memory_manager.describe_recall):
    # "<glyph> <Provider> — recalled N memories" / "recalled 1 memory" /
    # "recalled relevant memory"; several providers join with two spaces.
    _rule("memory-recall",
          r"^\s*\S{1,4}\s*[^\n—]{1,60}\s+—\s+recalled\s+(?:\d+\s+memor(?:y|ies)|relevant memory)\b",
          "hide", "assistant", "Memory recall notices (“Hindsight — recalled N memories”)"),
    # Background self-improvement review ("💾 Self-improvement review: Skill 'x'
    # patched · Skill 'y' patched (…)") and its shorter legacy form.
    _rule("self-improvement-review",
          r"^\s*💾\s*(?:Self-improvement review:|Skill\s+['\"].+?['\"]\s+(?:created|updated|improved|patched)\b)",
          "hide", "assistant", "Self-improvement review notices", re.IGNORECASE),
    # One-time Codex compaction notice (hermes agent/agent_init_compression_notice.py,
    # replayed to gateway users as an assistant line on a fresh install's first
    # turn — box round 1: "ℹ Codex gpt-6-astra caps context at 272K, so
    # auto-compaction was raised to 85% (from 50%) …  Opt back out: hermes config
    # set …"). Pure housekeeping: an operator setting, a CLI command to undo it.
    _rule("compaction-autoraise",
          r"^\s*ℹ\ufe0f?\s*Codex\s+\S+\s+caps context at\s+\d+K,\s+so auto-compaction was raised\b",
          "hide", "assistant", "Context-window housekeeping (“caps context at …K, so auto-compaction was raised”)"),
    # The agent's "no reply needed" token as the WHOLE reply (hermes
    # gateway/response_filters.LIVE_GATEWAY_SILENT_MARKERS, the interactive
    # exact rule): "[SILENT]" (also padded "[ SILENT ]" or carrying an
    # invisible character) and "NO_REPLY". hermes suppresses delivery of such
    # a turn but keeps the row in the transcript, so it reaches Parley through
    # the stored rows (and through send() on a gateway that lets it pass). A
    # reply that merely contains the token inside real text is conversation.
    _rule("silent-reply",
          r"^" + _INVISIBLE + r"(?:\[" + _INVISIBLE + r"SILENT" + _INVISIBLE + r"\]|NO_REPLY)" + _INVISIBLE + r"\Z",
          "hide", "assistant", "“No reply needed” tokens ([SILENT], NO_REPLY) sent as the whole reply",
          re.IGNORECASE),
    # The model-facing copy of a mid-turn /steer: Parley already shows the
    # user's own words (parley_state._is_steer_injection, Regression).
    _rule("steer-injection",
          r"^\s*(?:\[OUT-OF-BAND USER MESSAGE|Gateway message origin \(JSON data)",
          "hide", "user", "Mid-turn steer injections (model-facing copies)"),
)

# ── User rules ────────────────────────────────────────────────────────
_lock = threading.Lock()
_user_rules: Tuple[Rule, ...] = ()
_user_patterns: Tuple[str, ...] = ()
_user_loaded = False


class PatternError(ValueError):
    """A user pattern that cannot be used; the message names the pattern."""


def compile_user_patterns(patterns: Iterable[Any]) -> Tuple[List[str], Tuple[Rule, ...]]:
    """Validate + compile. Returns (cleaned strings, rules). Raises
    PatternError on the first bad entry so the settings route can 400."""
    cleaned: List[str] = []
    rules: List[Rule] = []
    seen = set()
    for entry in patterns:
        if not isinstance(entry, str):
            raise PatternError(f"message filter entries must be strings; got {type(entry).__name__}")
        p = entry.strip()
        if not p or p in seen:
            continue
        if len(p) > MAX_USER_PATTERN_LEN:
            raise PatternError(f"message filter too long ({len(p)} chars; max {MAX_USER_PATTERN_LEN})")
        try:
            compiled = re.compile(p, re.IGNORECASE)
        except re.error as err:
            raise PatternError(f"message filter {p!r} is not a valid regular expression: {err}") from err
        if compiled.search("") is not None:
            raise PatternError(f"message filter {p!r} matches every message")
        seen.add(p)
        cleaned.append(p)
        rules.append(Rule(id=f"user:{len(cleaned)}", pattern=compiled, action="hide", role="assistant",
                          label=p, source="user"))
        if len(cleaned) > MAX_USER_PATTERNS:
            raise PatternError(f"too many message filters (max {MAX_USER_PATTERNS})")
    return cleaned, tuple(rules)


def set_user_patterns(patterns: Iterable[Any]) -> List[str]:
    """Replace the in-process user rules (settings apply + boot). Returns
    the cleaned list that was installed."""
    global _user_rules, _user_patterns, _user_loaded
    cleaned, rules = compile_user_patterns(patterns)
    with _lock:
        _user_rules = rules
        _user_patterns = tuple(cleaned)
        _user_loaded = True
    return cleaned


def user_patterns() -> List[str]:
    _ensure_loaded()
    return list(_user_patterns)


def _ensure_loaded() -> None:
    """Lazy boot load from ``parley.message_filters`` in hermes'
    config.yaml. Never raises: a bad stored pattern is logged and
    skipped so one typo cannot take the filters down."""
    global _user_loaded
    if _user_loaded:
        return
    with _lock:
        if _user_loaded:
            return
        _user_loaded = True
    patterns: List[Any] = []
    try:
        from .parley_route_settings import read_hermes_config  # noqa: WPS433
        cfg = read_hermes_config()
        raw = (cfg.get("parley") or {}).get("message_filters") if isinstance(cfg, dict) else None
        if isinstance(raw, list):
            patterns = raw
    except Exception as err:  # config unreadable: built-ins only
        logger.debug("[parley] message filters: config read failed: %s", err)
    good: List[str] = []
    for p in patterns:
        try:
            compile_user_patterns([p])
            good.append(p)
        except PatternError as err:
            logger.warning("[parley] message filters: skipping stored pattern: %s", err)
    try:
        set_user_patterns(good)
    except PatternError:
        pass


def rules() -> Tuple[Rule, ...]:
    _ensure_loaded()
    with _lock:
        return BUILTIN_RULES + _user_rules


def match(text: Optional[str], role: Role = "assistant") -> Optional[Rule]:
    """The first rule the text matches for this role, or None."""
    if not isinstance(text, str) or not text:
        return None
    for r in rules():
        if r.matches(text, role):
            return r
    return None


#: Origins whose messages, and the agent's replies to them, are plumbing.
HIDDEN_ORIGINS = frozenset({"live_cancel"})
#: The one message each hidden origin may carry (a live call's stop).
_HIDDEN_TEXT = {"live_cancel": "/stop"}


def hidden_input(text: Optional[str], origin: Optional[str], attachments: Any = None) -> bool:
    """Is this incoming message plumbing rather than conversation? Only for
    exactly the message its origin exists for, with nothing attached: the
    origin must not hide anything else a client might send."""
    return (origin in HIDDEN_ORIGINS and not attachments
            and isinstance(text, str) and text.strip() == _HIDDEN_TEXT[origin])


def classify(text: Optional[str], role: Role = "assistant",
             metadata: Optional[Dict[str, Any]] = None, origin: Optional[str] = None) -> Action:
    """'show' | 'pulse' | 'hide'. A gateway that marks a send
    ``non_conversational`` (hermes' Discord convention) is hidden
    without needing a pattern. ``origin``: who put the message the line
    is (a user line) or answers (an assistant line), when known."""
    if origin in HIDDEN_ORIGINS:
        return "hide"
    if metadata and metadata.get("non_conversational") is True:
        return "hide"
    if metadata and metadata.get("display_kind") in HIDDEN_DISPLAY_KINDS:
        return "hide"
    r = match(text, role)
    return r.action if r else "show"


def is_hidden(text: Optional[str], role: Role) -> bool:
    r = match(text, role)
    return bool(r and r.action == "hide")


# ── hermes' own display contract for stored rows ─────────────────────
# hermes types some ``messages`` rows itself in ``display_kind`` (a free
# TEXT column; NULL = an ordinary row). Present in 0.23.4's schema as well
# as 1.0.7's (persistence/sqlite/_schema_ddl.py), absent from older
# state.db files and from many test fixtures — so readers select it with a
# NULL fallback (parley_state.display_cols) and pass it here.
#
#   'hidden' — "no surface paints this row": a held / muted turn's
#       assistant commentary (agent/session_persistence.py,
#       agent/stream_delivery.py), the interrupted-reply placeholder,
#       compressed-summary carriers, heartbeat wakes
#       (completion_notices/rendering.HEARTBEAT_DISPLAY_KIND), suppressed
#       delegation results. Never a bubble, never unread, never a reply.
#   'steer'  — the model-facing copy of a mid-turn /steer (agent/
#       prompt_builder.STEER_DISPLAY_KIND); the same row the
#       "steer-injection" text rule hides, typed by hermes.
#
# Every other kind is either a timeline event shown as a collapsed line
# (parley_state.HERMES_EVENT_KINDS) or an ordinary row.
HIDDEN_DISPLAY_KINDS = frozenset({"hidden", "steer"})


def is_hidden_row(role: Optional[str], content: Any, display_kind: Optional[str] = None) -> bool:
    """THE answer to "is this stored transcript row invisible to the
    user?" — hermes' own verdict (``display_kind``) combined with the
    message-filter rules on its text. Every read path, unread, search,
    pins, the importer and the turn linker ask this one function."""
    if display_kind in HIDDEN_DISPLAY_KINDS:
        return True
    return is_hidden(content if isinstance(content, str) else None, (role or "") or "assistant")


def is_pulse(text: Optional[str]) -> bool:
    r = match(text, "assistant")
    return bool(r and r.action == "pulse")


# hermes' terminal backend brackets side data in per-session sentinels it
# normally strips from a command's output (tools/environments/
# base_session_env.py: ``__HERMES_PIPE_<sid>__<statuses>__HERMES_PIPE_<sid>__``,
# and the CWD / CWD-fallback twins). A background process's output reaches
# the agent's completion notice ("[IMPORTANT: Background process … completed
# …]") unsplit, so the stored notice row carries them.
_MARKER_PAIR = re.compile(r"\n?[^\S\n]*(__HERMES_(?:PIPE|CWDFB|CWD)_[\w-]+?__)[^\n]*?\1[^\S\n]*")
_MARKER_LONE = re.compile(r"__HERMES_(?:PIPE|CWDFB|CWD)_[\w-]+?__")


def strip_machinery_markers(text: Any) -> Any:
    """``text`` without hermes' terminal sentinels (a pair and what it
    brackets, or a lone one left by a cut output). Anything else is
    returned unchanged."""
    if not isinstance(text, str) or "__HERMES_" not in text:
        return text
    return _MARKER_LONE.sub("", _MARKER_PAIR.sub("", text))


# ── The failed-edit footer hermes appends to a reply ──────────────────
# hermes (agent/turn_finalizer._append_file_mutation_footer, text from
# agent/turn_explainers._format_file_mutation_failure_footer and the
# ``explainer.file_mutation.*`` strings) joins this to the END of the agent's
# own reply with a blank line when a file edit failed and was never redone:
#
#   <reply prose>
#
#   ⚠️ File-mutation verifier: N file edit(s) FAILED this turn despite any wording above …
#     • `path` — [tool] one-line error preview        (≤10 lines)
#     • … and M more
#
# It is machine text embedded IN a reply, so the whole-message hide/pulse
# rules cannot take it; the rule here is the smallest extension: split the
# trailing footer off, keep the prose, and show the information as one
# compact line (no paths, no "File-mutation verifier" wording). The live
# send(), every transcript reader (v2, v3, envelope twins) and search ask
# this one function, so chat, push text and history agree. The voice bridge
# has the same matcher (audio-bridge/live_text.py); keep the two in step —
# it also recognises this one-line notice, because the voice bridge reads
# replies from /v1/responses, which is built from the same send() envelopes.
# The per-file detail stays in the turn's tool activity (the failed
# write_file/patch results), which is where it lives in hermes too.
# A footer is the TAIL of the text, so a reply that merely mentions the words
# (mid-sentence, or on a line followed by more prose) is left whole.
_VERIFIER_FOOTER = re.compile(
    r"(?:\A|(?<=\n)\n?)[ \t]*(?:\u26a0\ufe0f?[ \t]*)?\**File-mutation verifier:\**[ \t]*(\d+)[ \t]+file edits?(?:\(s\))?"
    r"[ \t]+failed\b[^\n]*(?:\n[ \t]*(?:[•*-]|…|[^\n]*? — \[\w+\])[^\n]*)*[ \t\n]*\Z",
    re.IGNORECASE)


def split_verifier_footer(text: Any) -> Tuple[Any, Optional[int]]:
    """``(reply without the footer, failed-edit count)``; the count is None
    (and ``text`` returned unchanged) when there is no footer."""
    if not isinstance(text, str) or "verifier" not in text.lower():
        return text, None
    m = _VERIFIER_FOOTER.search(text)
    if not m:
        return text, None
    return text[:m.start()].rstrip(), int(m.group(1))


def verifier_notice(count: int) -> str:
    """The compact line shown in place of the footer."""
    what = "1 file edit failed" if count == 1 else f"{count} file edits failed"
    return f"⚠️ {what}."


def soften_verifier_footer(text: Any) -> Any:
    """``text`` with a trailing verifier footer replaced by its one-line
    notice; anything else unchanged. Idempotent."""
    prose, count = split_verifier_footer(text)
    if count is None:
        return text
    notice = verifier_notice(count)
    return f"{prose}\n\n{notice}" if prose else notice


def describe_builtin() -> str:
    """One line for the read-only settings row."""
    return " · ".join(r.label for r in BUILTIN_RULES)


def _reset_for_tests() -> None:
    global _user_rules, _user_patterns, _user_loaded
    with _lock:
        _user_rules = ()
        _user_patterns = ()
        _user_loaded = False
