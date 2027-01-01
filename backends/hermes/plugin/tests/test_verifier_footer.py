"""hermes' failed-edit footer is never reply prose in the chat.

hermes (agent/turn_finalizer._append_file_mutation_footer) joins a
``⚠️ File-mutation verifier: N file edit(s) FAILED …`` block to the END of the
agent's reply when a file edit failed. parley_message_filters splits it off
(``split_verifier_footer``) and the live send, v2/v3 readers and search show
one line, ``⚠️ N file edit(s) failed.``, instead. The voice bridge has the
same matcher (audio-bridge/tests/test_verifier_footer.py).
"""
from __future__ import annotations

import asyncio
import os
import sqlite3
import sys
import time

import pytest

from .. import parley_message_filters as mf
from .. import parley_state as state
from ..parley_db import ParleyDB

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_user_message_broadcast import _load_plugin, _make_adapter, _make_current_schema_state_db  # noqa: E402

CHAT = "c0a01ab1-5157-4e11-8e1e-000000000002"
PROSE = "The new evidence note is saved, but this runtime blocked updates to the older monitoring file."
PATH = "/home/jscholz/code/hermes-agent-private/workspace/documents/flat-repairs-monitor-state.json"
# hermes 1.0.7 (locales/en.yaml explainer.file_mutation.*), one failed file.
HEADER = ("⚠️ File-mutation verifier: {n} file edit(s) FAILED this turn despite any wording above that may "
          "suggest otherwise. Run `git status` or `read_file` to confirm what actually landed.")
ENTRY = "  • `{path}` — [patch] Write denied: '{path}' is outside HERMES_WRITE_SAFE_ROOT (/opt/data). …"
ONE = PROSE + "\n\n" + HEADER.format(n=1) + "\n" + ENTRY.format(path=PATH)
MANY = (PROSE + "\n\n" + HEADER.format(n=12) + "\n"
        + "\n".join(ENTRY.format(path=f"/opt/data/a{i}.json") for i in range(10)) + "\n  • … and 2 more")
# The wording the owner saw in the chat (lowercase, plain singular, no bullets).
SEEN = (PROSE + " File-mutation verifier: 1 file edit failed this turn despite any wording above that may "
        "suggest otherwise. Run git status or read_file to confirm what actually landed.\n"
        "documents/flat-repairs-monitor-state.json — [patch] Write denied: '" + PATH + "' is outside "
        "HERMES_WRITE_SAFE_ROOT (/opt/data). …")
SEEN_LINES = SEEN.replace(" File-mutation", "\n\nFile-mutation", 1).replace("wrote. Run", "wrote.\nRun")


@pytest.fixture
def db(tmp_path):
    db = ParleyDB(tmp_path / "parley.db")
    yield db
    db.close()


def test_singular_footer_is_split_off_the_prose():
    assert mf.split_verifier_footer(ONE) == (PROSE, 1)
    assert mf.soften_verifier_footer(ONE) == PROSE + "\n\n⚠️ 1 file edit failed."


def test_plural_footer_with_ten_file_lines_and_the_overflow_line():
    assert mf.split_verifier_footer(MANY) == (PROSE, 12)
    out = mf.soften_verifier_footer(MANY)
    assert out == PROSE + "\n\n⚠️ 12 file edits failed."
    assert "verifier" not in out.lower() and "/opt/data" not in out


def test_the_no_bullet_plain_wording_is_matched_when_it_starts_a_line():
    text = SEEN_LINES.replace("wrote.\nRun", "wrote. Run")
    prose, count = mf.split_verifier_footer(text)
    assert count == 1 and prose == PROSE


def test_a_footer_only_reply_becomes_just_the_notice():
    text = HEADER.format(n=2) + "\n" + ENTRY.format(path="/opt/data/a.json") + "\n" + ENTRY.format(path="/opt/data/b.json")
    assert mf.soften_verifier_footer(text) == "⚠️ 2 file edits failed."


def test_softening_is_idempotent_and_leaves_normal_replies_alone():
    once = mf.soften_verifier_footer(MANY)
    assert mf.soften_verifier_footer(once) == once
    for text in ("", "All good.", None, 5):
        assert mf.soften_verifier_footer(text) == text


@pytest.mark.parametrize("text", [
    "The File-mutation verifier: 1 file edit failed message is a hermes feature I can explain.",
    "Hermes prints 'File-mutation verifier: 2 file edits FAILED' when a patch fails, and then I retry.",
    "Here is the footer it adds:\n\nFile-mutation verifier: 1 file edit FAILED this turn.\n\nI fixed that afterwards.",
    "I ran the file-mutation verifier and 3 file edits succeeded.",
])
def test_a_reply_that_only_mentions_the_words_is_not_cut(text):
    assert mf.split_verifier_footer(text) == (text, None)
    assert mf.soften_verifier_footer(text) == text


def test_the_footer_is_not_a_hide_rule_the_reply_stays_a_reply():
    assert mf.classify(ONE, "assistant") == "show"


# ── live: one envelope, the notice in place of the footer ───────────────

def test_live_send_carries_the_notice_not_the_footer():
    plugin = _load_plugin()
    adapter = _make_adapter(plugin)
    sent = []

    async def capture(env):
        sent.append(dict(env))
        return True
    adapter._safe_send_envelope = capture
    adapter._lifecycle.start(CHAT, "t1", "umsg_1")
    assert asyncio.run(adapter.send(CHAT, ONE)).success
    delta = [e for e in sent if e["type"] == "reply_delta"][0]
    assert delta["text"] == PROSE + "\n\n⚠️ 1 file edit failed."
    assert "File-mutation" not in str(sent) and PATH not in str(sent)


# ── stored rows: v2 and v3 readers agree ────────────────────────────────

def _state_db(tmp_path):
    return _make_current_schema_state_db(tmp_path / "state.db", chat_id=CHAT)


def _add(path, role, content, ts):
    with sqlite3.connect(path) as conn:
        sid = conn.execute("SELECT id FROM sessions LIMIT 1").fetchone()[0]
        return conn.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)",
                            (sid, role, content, ts)).lastrowid


def test_v2_reader_shows_the_notice(db, tmp_path):
    path = _state_db(tmp_path)
    now = time.time()
    _add(path, "user", "update the files", now)
    _add(path, "assistant", ONE, now + 1)
    items = state.list_messages_for_chat_with_state_db_source(db, path, CHAT, "parley")["items"]
    assert [i["content"] for i in items if i["role"] == "assistant"] == [PROSE + "\n\n⚠️ 1 file edit failed."]


def test_v3_reader_shows_the_same_for_a_twin_an_older_plugin_stored_raw(db, tmp_path):
    path = _state_db(tmp_path)
    now = time.time()
    u = _add(path, "user", "update the files", now)
    a = _add(path, "assistant", MANY, now + 1)
    state.upsert_msg_link(db, id="umsg_1", chat_id=CHAT, role="user", content="update the files",
                          agent_row_id=str(u), status="final")
    state.upsert_msg_link(db, id="msg_1", chat_id=CHAT, role="assistant", content=MANY,
                          agent_row_id=str(a), status="final")
    items, _ = state._build_v3_items(db, path, CHAT)
    assert [i["content"] for i in items if i["role"] == "assistant"] == [PROSE + "\n\n⚠️ 12 file edits failed."]
