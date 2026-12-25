"""Shared spoken formatting and meeting disclosure rules."""
import re

# What goes back to the speech model as the tool result: plain text (no
# Markdown) and at most this long. Servers read it out nearly verbatim
# and some cap it (the owner's duplex server at ~700 chars). The agent's
# FULL reply is in the chat as its normal turn either way.
MAX_SPOKEN_RESULT_CHARS = 700

_MD_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_MD_FENCE = re.compile(r"```[^\n]*\n?")
_MD_HEADING = re.compile(r"^\s{0,3}#{1,6}\s*", re.M)
_MD_BULLET = re.compile(r"^\s*(?:[-*+•]|\d+[.)])\s+", re.M)
_MD_EMPHASIS = re.compile(r"(\*\*|__|\*|_|`|~~)(?=\S)(.+?)(?<=\S)\1")
_MD_TABLE_RULE = re.compile(r"^\s*\|?\s*:?-{3,}.*$", re.M)
_URL = re.compile(r"https?://\S+")


def plain_text(text: str) -> str:
    """Markdown → the words, for a model that reads them aloud."""
    out = _MD_FENCE.sub("", text or "")
    out = _MD_LINK.sub(r"\1", out)
    out = _MD_TABLE_RULE.sub("", out)
    out = _MD_HEADING.sub("", out)
    out = _MD_BULLET.sub("", out)
    for _ in range(2):
        out = _MD_EMPHASIS.sub(r"\2", out)
    out = _URL.sub("(link in the chat)", out)
    out = out.replace("|", " ")
    lines = [" ".join(line.split()) for line in out.splitlines()]
    lines = [line for line in lines if line]
    # A line break that ended a list item or heading ends a sentence.
    joined = [line if i == len(lines) - 1 or line.endswith((".", "!", "?", ":", ";", ",")) else line + "."
              for i, line in enumerate(lines)]
    return " ".join(" ".join(joined).split())


def spoken(text: str, limit: int = MAX_SPOKEN_RESULT_CHARS) -> str:
    """Plain text, cut at a sentence end before ``limit`` characters.

    Only for answers the bridge speaks WITHOUT Assist: tool results for a
    server-hosted or legacy Realtime server and the inject that re-sends one
    after a reconnect (live_session). With Assist, the whole answer goes to
    the library, which shapes what is said (live_assist.public_result)."""
    out = plain_text(text)
    if len(out) <= limit:
        return out
    cut = out[: limit - 1]
    end = max(cut.rfind(". "), cut.rfind("! "), cut.rfind("? "))
    if end >= limit // 2:
        cut = cut[: end + 1]
    return cut.rstrip() + "…"


MEETING_PREAMBLE = (
    "[Meeting with other people present. Anyone in the room may have asked this. "
    "Do not say the owner's private information aloud (contacts, health, finances, private messages, "
    "calendar details beyond free/busy, credentials). Prefix EACH sensitive line with PRIVATE: "
    "for the owner's screen only. Leave disclosure to the owner.]\n\n"
)


def meeting_public(text: str, *, fallback="I've sent that to the owner privately.") -> str:
    lines = text.splitlines()
    public = [re.split(r"\bPRIVATE:", line, maxsplit=1, flags=re.I)[0].rstrip() for line in lines]
    if public == lines:
        return text
    return "\n".join(line for line in public if line).strip() or fallback
