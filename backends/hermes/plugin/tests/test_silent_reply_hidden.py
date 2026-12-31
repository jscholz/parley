"""The agent's "no reply needed" token is never a chat row.

hermes lets the agent answer a turn that needs no reply with a bare silence
marker (gateway/response_filters.LIVE_GATEWAY_SILENT_MARKERS: "[SILENT]",
"NO_REPLY", …). The gateway suppresses delivery of such a turn but keeps the
assistant row in the transcript ("the [SILENT] turn stays persisted"), and a
newer gateway was seen answering a background-process notice with one that
Parley then rendered as a bubble. parley_message_filters' "silent-reply" rule
hides the whole-reply token on every seam: the live send, the stored rows on
each read path, unread, push, the turn linker. The background notice before it
stays one collapsed line, without hermes' terminal sentinels.
"""
from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import sys
import time

import pytest

from .. import parley_message_filters as mf
from .. import parley_state as state
from .. import parley_turn_linker as linker
from ..parley_db import ParleyDB
from ..parley_unread import _compute_unread_uncached

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_user_message_broadcast import _load_plugin, _make_adapter, _make_current_schema_state_db  # noqa: E402

CHAT = "c0a01ab1-5157-4e11-8e1e-000000000001"
SILENT_FORMS = ["[SILENT]", "  [SILENT]\n", "\n[SILENT]  ", "[ SILENT ]", "[silent]", "\u200b[SILENT]\ufeff",
                "NO_REPLY", " NO_REPLY\n"]
CONVERSATION = ["Done. [SILENT]", "[SILENT] nothing new this tick", "I answer [SILENT] when nothing is needed.",
                "Silent retry succeeded.", "SILENT", "NO_REPLY was the old token", "[SILENCE]", "[URGENT]"]
# The 1.0.7 rehearsal's internal notice (shape of hermes
# tools/process_registry_notifications.format_process_notification),
# with the terminal backend's pipe-status and CWD sentinels left in the output.
NOTICE = ("[IMPORTANT: Background process proc_5c1e completed normally (exit code 0).\n"
          "Command: sleep 25\nOutput:\n\n__HERMES_PIPE_a1b2c3__0__HERMES_PIPE_a1b2c3__\n"
          "__HERMES_CWD_a1b2c3__/workspace__HERMES_CWD_a1b2c3__]")


@pytest.fixture(autouse=True)
def _fresh_rules():
    mf._reset_for_tests()
    mf.set_user_patterns([])
    yield
    mf._reset_for_tests()


@pytest.fixture
def db(tmp_path):
    db = ParleyDB(tmp_path / "parley.db")
    yield db
    db.close()


# ── the rule ──────────────────────────────────────────────────────────

def test_only_the_whole_token_on_an_assistant_line_is_hidden():
    for text in SILENT_FORMS:
        assert mf.classify(text, "assistant") == "hide", repr(text)
        assert mf.match(text).id == "silent-reply", repr(text)
        assert mf.classify(text, "user") == "show", "the user's own words are never filtered"
    for text in CONVERSATION:
        assert mf.classify(text, "assistant") == "show", repr(text)
    assert "silent-reply" in [r.id for r in mf.BUILTIN_RULES]
    assert "[SILENT]" in mf.describe_builtin(), "the read-only settings row names it"


# ── live: no envelope, so no bubble, push, badge, write-through or replay ─

def test_a_silent_send_makes_no_envelope_and_leaves_the_turn_unanswered():
    plugin = _load_plugin()
    adapter = _make_adapter(plugin)
    sent = []

    async def capture(env):
        sent.append(dict(env))
        return True
    # The ONE seam every envelope goes through: write-through persistence,
    # the in-flight turn buffer, push and unread all hang off it.
    adapter._safe_send_envelope = capture

    adapter._lifecycle.start(CHAT, "t1", "umsg_1")
    for text in SILENT_FORMS:
        res = asyncio.run(adapter.send(CHAT, text))
        assert res.success and res.message_id
    assert sent == []
    end = adapter._lifecycle.complete(CHAT, "t1", "success")
    # A silent turn ends quietly: success, not replied. The client's "no reply"
    # notice is only for a failed or cancelled turn, and the /v1/responses route
    # answers response.incomplete (no synthesized empty bubble).
    assert (end["outcome"], end["replied"]) == ("success", False)

    adapter._lifecycle.start(CHAT, "t2", "umsg_2")
    asyncio.run(adapter.send(CHAT, "I answer [SILENT] when nothing is needed."))
    assert [e["type"] for e in sent] == ["reply_delta", "reply_final"]
    assert adapter._lifecycle.complete(CHAT, "t2", "success")["replied"] is True


def test_a_silent_answer_ends_the_blocking_response_as_incomplete(monkeypatch):
    plugin = _load_plugin()
    route = plugin.parley_route_responses
    monkeypatch.setattr(route, "_TURN_TIMEOUT_S", 3)
    adapter = _make_adapter(plugin)
    adapter._turn_buffer = None
    queue: asyncio.Queue = asyncio.Queue()

    async def dispatch(*, chat_id, text, attachments=None, user_message_id=""):
        # hermes sends the token (hidden: nothing reaches the queue), then ends the turn.
        await adapter.send(chat_id, "[SILENT]")
        queue.put_nowait({"type": "turn_end", "user_message_id": user_message_id, "outcome": "success",
                          "replied": False})
    adapter._dispatch_message = dispatch

    async def run():
        return await route._handle_blocking(adapter, CHAT, "anything?", queue, "resp_1", "msg_1", 0,
                                            user_message_id="umsg_1")
    body = json.loads(asyncio.run(run()).text)
    assert body["status"] == "incomplete" and body["incomplete_details"]["reason"] == "turn_ended"


# ── stored rows: every read path ───────────────────────────────────────

def _state_db(tmp_path, *, display=False):
    path = _make_current_schema_state_db(tmp_path / "state.db", chat_id=CHAT)
    with sqlite3.connect(path) as conn:
        if display:
            conn.execute("ALTER TABLE messages ADD COLUMN display_kind TEXT")
            conn.execute("ALTER TABLE messages ADD COLUMN display_metadata TEXT")
    return path


def _add(path, role, content, ts, display_kind=None):
    with sqlite3.connect(path) as conn:
        sid = conn.execute("SELECT id FROM sessions LIMIT 1").fetchone()[0]
        if display_kind:
            cur = conn.execute("INSERT INTO messages (session_id, role, content, timestamp, display_kind) "
                               "VALUES (?, ?, ?, ?, ?)", (sid, role, content, ts, display_kind))
        else:
            cur = conn.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)",
                               (sid, role, content, ts))
        return cur.lastrowid


def test_the_rehearsal_transcript_reads_back_as_one_notice_line_and_no_bubble(db, tmp_path):
    """The 1.0.7 shape: an internal_notification user row, then the agent's
    `[SILENT]` stored as a plain assistant row (display_kind NULL)."""
    path = _state_db(tmp_path, display=True)
    now = time.time()
    _add(path, "user", "Sleep 25 then say BANANA", now)
    _add(path, "assistant", "BANANA", now + 1)
    _add(path, "user", NOTICE, now + 2, display_kind="internal_notification")
    _add(path, "assistant", "[SILENT]", now + 3)
    items = state.list_messages_for_chat_with_state_db_source(db, path, CHAT, "parley")["items"]
    assert [i["content"] for i in items if i["role"] == "assistant"] == ["BANANA"]
    notice = [i for i in items if i.get("display_kind") == "internal_notification"]
    assert len(notice) == 1
    assert notice[0]["origin"] == "hermes" and notice[0]["display_text"] == "Background process finished"
    assert "__HERMES_" not in notice[0]["content"], "the disclosure body carries no terminal sentinels"
    assert notice[0]["content"].startswith("[IMPORTANT: Background process proc_5c1e completed normally")
    assert "Command: sleep 25" in notice[0]["content"]


def test_parley_db_rows_never_import_or_serve_the_token(db):
    row = {"id": 7, "role": "assistant", "content": "[SILENT]", "timestamp": 1.0,
           "tool_name": None, "tool_call_id": None, "tool_calls": None}
    assert state.insert_legacy_twin(db, CHAT, row) is False, "the importer refuses it"
    # One stored by an older plugin is hidden on read.
    state.upsert_msg_link(db, id="umsg_1", chat_id=CHAT, role="user", content="ping", status="final")
    state.upsert_msg_link(db, id="msg_1", chat_id=CHAT, role="assistant", content="[SILENT]", status="final")
    state.upsert_msg_link(db, id="msg_2", chat_id=CHAT, role="assistant", content="pong", status="final")
    page = state.list_messages_for_chat(db, CHAT, limit=200)
    assert [it["content"] for it in page["items"]] == ["ping", "pong"]


def test_the_v3_reader_never_serves_a_linked_token_row(db, tmp_path):
    path = _state_db(tmp_path)
    now = time.time()
    user_row = _add(path, "user", "ping", now)
    silent_row = _add(path, "assistant", "[SILENT]", now + 1)
    state.upsert_msg_link(db, id="umsg_1", chat_id=CHAT, role="user", content="ping",
                          agent_row_id=str(user_row), status="final")
    state.upsert_msg_link(db, id="msg_1", chat_id=CHAT, role="assistant", content="[SILENT]",
                          agent_row_id=str(silent_row), status="final")
    items, _ = state._build_v3_items(db, path, CHAT)
    assert [i["content"] for i in items] == ["ping"]


# ── unread ─────────────────────────────────────────────────────────────

def test_a_silent_row_is_never_unread(db, tmp_path):
    path = _state_db(tmp_path)
    now = time.time() + 60
    _add(path, "user", NOTICE, now)
    _add(path, "assistant", "[SILENT]", now + 1)
    _add(path, "assistant", "NO_REPLY", now + 2)
    # Envelope-only (pre-flush) rows go through the same filter.
    state.upsert_msg_link(db, id="msg_a", chat_id=CHAT, role="assistant", content=" [SILENT] ", status="final")
    assert _compute_unread_uncached(db=db, state_db_path=path, source="parley")["total"] == 0
    _add(path, "assistant", "a real reply", now + 3)
    assert _compute_unread_uncached(db=db, state_db_path=path, source="parley")["total"] == 1


# ── turn linker ────────────────────────────────────────────────────────

def test_the_linker_never_links_a_reply_envelope_to_the_token_row():
    """A human turn's silence is rejected by hermes: it delivers a fallback
    line while the stored row stays `[SILENT]`. That envelope keeps its own
    row instead of being linked to one nobody sees."""
    rows = [{"id": 1, "role": "user", "content": "ping", "tool_call_id": None, "tool_calls": None},
            {"id": 2, "role": "assistant", "content": "[SILENT]", "tool_call_id": None, "tool_calls": None}]
    out = linker.classify_window_rows(rows, user_message_id="umsg_1", user_text="ping",
                                      final_message_id="msg_fallback")
    assert [(c["agent_row_id"], c["msg_id"]) for c in out["claims"]] == [("1", "umsg_1")]
    assert out["unclaimed"] == {"2": "hidden"} and "final_no_row" in out["flags"]
    # A real reply after it is still the turn's final.
    rows.append({"id": 3, "role": "assistant", "content": "pong", "tool_call_id": None, "tool_calls": None})
    out = linker.classify_window_rows(rows, user_message_id="umsg_1", user_text="ping",
                                      final_message_id="msg_2")
    assert ("3", "msg_2") in [(c["agent_row_id"], c["msg_id"]) for c in out["claims"]]


# ── the sentinel scrubber on its own ───────────────────────────────────

def test_machinery_markers_are_scrubbed_and_nothing_else():
    assert mf.strip_machinery_markers(NOTICE) == (
        "[IMPORTANT: Background process proc_5c1e completed normally (exit code 0).\n"
        "Command: sleep 25\nOutput:\n]")
    # A cut output can leave one half of a pair.
    assert mf.strip_machinery_markers("tail\n0__HERMES_PIPE_x_y__\n") == "tail\n0\n"
    for text in ("plain output", "__HERMES__ is a word here", "", None, 5):
        assert mf.strip_machinery_markers(text) == text
