"""Hermes' failed-edit footer ("⚠️ File-mutation verifier: N file edit(s) FAILED …") is a screen
notice. The result filter Assist runs on every agent answer replaces it with one short sentence
(no paths, no tool names), said first so shaping a long answer cannot cut it."""
import os
import sys

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import live_assist  # noqa: E402
from live_text import split_verifier_footer  # noqa: E402

PROSE = "The new evidence note is saved, but this runtime blocked updates to the older monitoring file."
PATH = "/home/jscholz/code/hermes-agent-private/workspace/documents/flat-repairs-monitor-state.json"
HEADER = ("⚠️ File-mutation verifier: {n} file edit(s) FAILED this turn despite any wording above that may "
          "suggest otherwise. Run `git status` or `read_file` to confirm what actually landed.")
ENTRY = "  • `{path}` — [patch] Write denied: '{path}' is outside HERMES_WRITE_SAFE_ROOT (/opt/data). …"
ONE = f"{PROSE}\n\n{HEADER.format(n=1)}\n{ENTRY.format(path=PATH)}"
MANY = (f"{PROSE}\n\n{HEADER.format(n=12)}\n"
        + "\n".join(ENTRY.format(path=f"/opt/data/a{i}.json") for i in range(10)) + "\n  • … and 2 more")
PLAIN = (f"{PROSE}\n\nFile-mutation verifier: 1 file edit failed this turn despite any wording above that may "
         f"suggest otherwise. Run git status or read_file to confirm what actually landed.\n"
         f"documents/flat-repairs-monitor-state.json — [patch] Write denied: '{PATH}' is outside "
         "HERMES_WRITE_SAFE_ROOT (/opt/data). …")


def said(text):
    return live_assist.public_result(text, user_name="Sam")


def test_the_footer_is_never_spoken_and_one_sentence_says_an_edit_failed():
    for text in (ONE, PLAIN):
        out = said(text)
        assert out == f"One file edit failed. {PROSE}"
        assert "verifier" not in out.lower() and "patch" not in out and "/" not in out


def test_several_failures_are_counted_in_plain_words():
    out = said(MANY)
    assert out == f"12 file edits failed. {PROSE}"
    assert "a3.json" not in out


def test_a_footer_only_answer_is_just_the_sentence():
    assert said(HEADER.format(n=2) + "\n" + ENTRY.format(path="/opt/data/a.json")) == "2 file edits failed."


def test_the_plugins_one_line_notice_is_said_the_same_way():
    # The bridge reads replies from the plugin's /v1/responses, which carries the notice the chat shows.
    assert said(f"{PROSE}\n\n⚠️ 1 file edit failed.") == f"One file edit failed. {PROSE}"
    assert said("⚠️ 3 file edits failed.") == "3 file edits failed."


def test_the_sentence_survives_shaping_a_long_answer():
    from sage_assist.shaping import shape
    long = " ".join(f"Item {i} is a meeting that was moved to a later slot today." for i in range(1, 16))
    text = said(f"{long}\n\n{HEADER.format(n=1)}\n{ENTRY.format(path=PATH)}")
    spoken, rest = shape(text, 40, live_assist.TRUNCATED_NOTE)
    assert spoken.startswith("One file edit failed.") and rest


@pytest.mark.parametrize("text", [
    "The File-mutation verifier: 1 file edit failed message is a hermes feature I can explain.",
    "Hermes prints 'File-mutation verifier: 2 file edits FAILED' when a patch fails, and then I retry.",
    "Here is the footer it adds:\n\nFile-mutation verifier: 1 file edit FAILED this turn.\n\nI fixed that afterwards.",
    "Two file edits failed earlier, but I redid them.",
])
def test_a_reply_that_only_mentions_the_words_is_spoken_whole(text):
    assert split_verifier_footer(text) == (text, None)
    assert "One file edit" not in said(text) and "file edits failed." != said(text)
