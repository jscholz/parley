#!/usr/bin/env python3
"""Launcher for hindsight-api that splits oversized conversation turns.

Why: hindsight 0.6.2 chunks a JSON conversation only at turn boundaries
(`fact_extraction._chunk_conversation`), so ONE very long message becomes ONE
chunk however big it is. On 2026-12-10 a message carrying an 81-page PDF
(216,000 chars, 81,000 tokens) went to the extraction model as a single
request, overflowed its context window and the whole turn was dropped from
memory.

What: before the server starts, wrap `_chunk_conversation` so that any turn
whose content is longer than SPLIT_TURN_CHARS is replaced by several turns of
the same role, each at most that long, cut at paragraph / line / sentence
boundaries. Every piece says which part it is and how the message began, so
the extraction model keeps the context. Turns under the limit are untouched,
so existing chunks keep their hashes and are not re-extracted.

Nothing in site-packages is edited: this file is what the box's `memory`
service runs. `--self-test` checks the wrapper against the installed server
code and exits; the image build runs it, so a server upgrade that moves the
function fails the build instead of silently bringing the bug back.

Copied from the reference install (local Hermes fork
hindsight-patches/serve.py); keep the two in step.
"""
from __future__ import annotations

import os
import sys

SPLIT_TURN_CHARS = int(os.getenv("HINDSIGHT_SPLIT_TURN_CHARS", "12000"))
_HEAD_CHARS = 240
_MARK = "_split_long_turns_installed"


def _split_text(text: str, limit: int) -> list[str]:
    from langchain_text_splitters import RecursiveCharacterTextSplitter

    return RecursiveCharacterTextSplitter(
        chunk_size=limit,
        chunk_overlap=0,
        length_function=len,
        is_separator_regex=False,
        separators=["\n\n", "\n", ". ", "! ", "? ", "; ", ", ", " ", ""],
    ).split_text(text)


def split_long_turns(turns: list[dict], limit: int = SPLIT_TURN_CHARS) -> list[dict]:
    """Replace each over-long turn by same-role pieces of at most `limit` chars
    of original text. Deterministic: the same input always gives the same
    pieces, which hindsight's delta retain relies on (it compares chunk hashes).
    """
    out: list[dict] = []
    for turn in turns:
        content = turn.get("content") if isinstance(turn, dict) else None
        if not isinstance(content, str) or len(content) <= limit:
            out.append(turn)
            continue
        parts = _split_text(content, limit)
        if len(parts) < 2:
            out.append(turn)
            continue
        role = turn.get("role") or "conversation"
        head = " ".join(content[:_HEAD_CHARS].split())
        for i, part in enumerate(parts, 1):
            piece = dict(turn)
            if i == 1:
                label = f"[part 1 of {len(parts)} of one long {role} message]"
            else:
                label = (
                    f"[part {i} of {len(parts)} of one long {role} message "
                    f"that began: {head} …]"
                )
            piece["content"] = f"{label}\n{part}"
            out.append(piece)
    return out


def install() -> None:
    from hindsight_api.engine.retain import fact_extraction as fe

    original = fe._chunk_conversation
    if getattr(original, _MARK, False):
        return

    def _chunk_conversation(turns, max_chars):
        return original(split_long_turns(turns), max_chars)

    setattr(_chunk_conversation, _MARK, True)
    fe._chunk_conversation = _chunk_conversation


def self_test() -> int:
    import json

    install()
    from hindsight_api.engine.retain import fact_extraction as fe

    big = "\n".join(f"Line {n}: amount {n * 17} on form {n % 40}." for n in range(9000))
    convo = [
        {"role": "user", "content": "User: file this\n" + big, "timestamp": "t"},
        {"role": "assistant", "content": "Assistant: Filed.", "timestamp": "t"},
    ]
    text = json.dumps(convo, ensure_ascii=False)
    chunks = fe.chunk_text(text, 3000)
    longest = max(len(c) for c in chunks)
    # Budget = the piece + its label + JSON escaping.
    budget = SPLIT_TURN_CHARS + _HEAD_CHARS + 600
    assert len(chunks) > len(text) // budget, f"not split: {len(chunks)} chunks"
    assert longest <= budget, f"chunk of {longest} chars exceeds {budget}"
    assert chunks == fe.chunk_text(text, 3000), "chunking is not deterministic"
    # No text lost: every source line is in exactly one piece.
    joined = "".join(t["content"] for c in chunks for t in json.loads(c))
    missing = [ln for ln in big.split("\n") if ln not in joined]
    assert not missing, f"{len(missing)} lines lost, e.g. {missing[0]!r}"
    # Short conversations are chunked exactly as stock hindsight does it.
    small = [{"role": "user", "content": "x" * 2000}, {"role": "assistant", "content": "y" * 2500}]
    assert split_long_turns(small) == small
    print(f"ok: {len(text):,} chars -> {len(chunks)} chunks, longest {longest:,} (limit {SPLIT_TURN_CHARS:,})")
    return 0


if __name__ == "__main__":
    if "--self-test" in sys.argv[1:]:
        sys.exit(self_test())
    install()
    from hindsight_api.main import main

    sys.exit(main())
