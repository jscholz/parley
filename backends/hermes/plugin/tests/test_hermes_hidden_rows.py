"""Rows hermes itself types hidden are hidden in Parley too — one predicate.

hermes stores some transcript rows with ``messages.display_kind='hidden'``
("no surface paints this row": a held or muted turn's commentary, the
interrupted-reply placeholder, heartbeat wakes, compressed-summary carriers)
and the model-facing copy of a mid-turn steer as ``'steer'``. Parley used to
decide visibility by text alone, so those rows reached the transcript as
bubbles and counted unread. ``parley_message_filters.is_hidden_row`` now
answers "is this row visible?" for every seam: the v2 and v3 readers, unread,
search, pins, the importer, the turn linker, the live send.

The v3 reader also gained the v2 reader's notice labels (hermes-origin
collapsed line, terminal sentinels stripped) through the same helper.

Fixtures come in both schema shapes (``hermes_state_fixtures``): the legacy
subset WITHOUT the display columns and hermes' own 1.0.7 DDL. A normal
conversation must read back byte-identical to the parent commit
(``golden/normal_conversation.json``, captured there on the same fixture).
"""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

from .. import parley_message_filters as mf
from .. import parley_state as state
from .. import parley_turn_linker as linker
from .. import parley_unread as unread
from ..parley_chat_migration import _audit_chat_sync
from ..parley_db import ParleyDB
from ..parley_search import fetch_candidates
from . import hermes_state_fixtures as fx
from .hermes_state_fixtures import BASE_TS, CHAT

GOLDEN = Path(__file__).parent / "golden" / "normal_conversation.json"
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
    d = ParleyDB(tmp_path / "parley.db")
    yield d
    d.close()


def _golden():
    return json.loads(GOLDEN.read_text(encoding="utf-8"))


def _items(page):
    return json.loads(json.dumps(page["items"], default=str))


def _seed_hidden(path, db, *, link=True):
    """hermes-typed hidden rows interleaved (by time) into the normal
    conversation, each linked the way an older plugin's reconcile would
    have imported it (so the v3 reader is exercised too)."""
    t = BASE_TS
    rows = [
        # A muted diagnostic turn's commentary (agent/session_persistence.py).
        ("assistant", "Checking the forecast service before I answer.", t + 5.2, "hidden",
         {"notification_category": "diagnostic"}),
        # The interrupted-reply placeholder: empty content, hidden.
        ("assistant", "", t + 5.3, "hidden", None),
        # A heartbeat wake (completion_notices/rendering.HEARTBEAT_DISPLAY_KIND).
        ("user", "[System: scheduled heartbeat — check background work]", t + 5.4, "hidden", None),
        # A steer's model-facing copy, text the text rule does NOT know.
        ("user", "also look at tomorrow", t + 5.5, "steer", None),
        # A held turn's commentary whose text is a plausible reply.
        ("assistant", "Grey, 6 °C, light rain later (draft).", t + 6.5, "hidden",
         {"pending_silence_turn": True, "silence_admission_id": "adm_1"}),
    ]
    ids = []
    for role, content, ts, kind, meta in rows:
        rid = fx.add_row(path, role, content, ts, display_kind=kind, display_metadata=meta)
        ids.append(rid)
        if link:
            state.upsert_msg_link(db, id=f"legacy:{rid}", chat_id=CHAT, role=role, content=content,
                                  agent_row_id=str(rid), created_at=ts)
    return ids


# ── the predicate ──────────────────────────────────────────────────────

def test_one_predicate_combines_hermes_display_kind_and_the_text_rules():
    assert mf.is_hidden_row("assistant", "a real reply", "hidden")
    assert mf.is_hidden_row("user", "also look at tomorrow", "steer")
    assert mf.is_hidden_row("assistant", "[SILENT]", None), "the text rules still apply"
    assert mf.is_hidden_row("assistant", "[SILENT]", "failed_turn"), "a typed row the text hides"
    for kind in (None, "", "internal_notification", "process_complete", "async_delegation_complete",
                 "model_switch", "personality_switch", "auto_continue", "plugin_card", "failed_turn",
                 "content_refused"):
        assert not mf.is_hidden_row("assistant", "a real reply", kind), kind
        assert not mf.is_hidden_row("user", "a real message", kind), kind
    # The live send honours a gateway that marks a send hidden the same way.
    assert mf.classify("anything", "assistant", {"display_kind": "hidden"}) == "hide"
    assert mf.classify("anything", "assistant", {"display_kind": "process_complete"}) == "show"
    # parley_state's name for it is the same function.
    assert state._is_hidden_row("assistant", "a real reply", "hidden")


# ── golden: a normal conversation is untouched ─────────────────────────

def test_a_normal_conversation_reads_back_identical_to_the_parent_commit(tmp_path):
    snap = fx.snapshot_normal_conversation(state, unread, ParleyDB, tmp_path)
    assert json.dumps(snap, ensure_ascii=False) == json.dumps(_golden(), ensure_ascii=False)


# ── hidden rows: invisible everywhere ──────────────────────────────────

def _readers(db, path):
    return {
        "v2": _items(state.list_messages_for_chat_with_state_db_source(db, path, CHAT, "parley")),
        "v3": _items(state.list_messages_for_chat_v3(db, path, CHAT)),
    }


def test_hidden_rows_are_invisible_in_v2_and_v3(db, tmp_path):
    path = fx.make_state_db(tmp_path / "state.db", "hermes_1_0_7")
    fx.seed_normal_conversation(state, db, path)
    _seed_hidden(path, db)
    golden = _golden()["hermes_1_0_7"]
    got = _readers(db, path)
    assert got["v2"] == golden["v2_tail"]["items"]
    assert got["v3"] == golden["v3_tail"]["items"]
    # Around/after reads share the builders.
    page = state.list_messages_after_for_chat_with_state_db_source(db, path, CHAT, "parley", after_id=2)
    assert all("draft" not in str(i["content"]) and "forecast service" not in str(i["content"])
               for i in page["items"])


def test_hidden_rows_are_never_unread(db, tmp_path):
    path = fx.make_state_db(tmp_path / "state.db", "hermes_1_0_7")
    fx.seed_normal_conversation(state, db, path)
    before = unread._compute_unread_uncached(db=db, state_db_path=path, source="parley")
    _seed_hidden(path, db)
    after = unread._compute_unread_uncached(db=db, state_db_path=path, source="parley")
    assert after == before == _golden()["hermes_1_0_7"]["unread"]


def test_the_importer_and_reconcile_never_import_or_link_a_hidden_row(db, tmp_path):
    path = fx.make_state_db(tmp_path / "state.db", "hermes_1_0_7")
    fx.seed_normal_conversation(state, db, path)
    hidden = _seed_hidden(path, db, link=False)
    # The held draft is text-identical to nothing, but an envelope carrying
    # exactly the hidden commentary's text must not be linked to it either.
    state.upsert_msg_link(db, id="msg_x", chat_id=CHAT, role="assistant",
                          content="Checking the forecast service before I answer.", created_at=BASE_TS + 9)
    state.reconcile_from_state_db(db, path, CHAT, "parley", force_full=True)
    linked = {r["agent_row_id"] for r in db.fetchall(
        "SELECT agent_row_id FROM msg_links WHERE chat_id = ? AND agent_row_id IS NOT NULL", (CHAT,))}
    assert not linked & {str(h) for h in hidden}
    # The post-import audit does not count them as unresolved.
    assert _audit_chat_sync(db, path, CHAT, "parley")["unresolved"] == 0


def test_a_hidden_row_is_never_a_turns_reply_or_user_row(tmp_path):
    path = fx.make_state_db(tmp_path / "state.db", "hermes_1_0_7")
    t = BASE_TS
    u = fx.add_row(path, "user", "ping", t + 1)
    fx.add_row(path, "user", "[System: heartbeat]", t + 1.5, display_kind="hidden")
    real = fx.add_row(path, "assistant", "pong", t + 2)
    fx.add_row(path, "assistant", "pong, and some commentary", t + 3, display_kind="hidden")
    with linker._connect_state_ro(path) as conn:
        rows = linker._window_rows(conn, CHAT, "parley", 0, 10)
    assert {r["display_kind"] for r in rows} == {None, "hidden"}, "the window carries hermes' verdict"
    out = linker.classify_window_rows(rows, user_message_id="umsg_1", user_text="ping",
                                      final_message_id="msg_1")
    claims = {(c["agent_row_id"], c["msg_id"]) for c in out["claims"]}
    assert claims == {(str(u), "umsg_1"), (str(real), "msg_1")}
    assert sorted(out["unclaimed"].values()) == ["hidden", "hidden"]


def test_hidden_rows_are_absent_from_search(tmp_path):
    path = fx.make_state_db(tmp_path / "state.db", "hermes_1_0_7")
    t = BASE_TS
    fx.add_row(path, "user", "what about the forecast", t + 1)
    fx.add_row(path, "assistant", "Checking the forecast service first.", t + 2, display_kind="hidden")
    fx.add_row(path, "assistant", "[SILENT]", t + 3)
    fx.add_row(path, "assistant", "The forecast says rain.", t + 4)
    with sqlite3.connect(path) as conn:
        conn.execute("CREATE VIRTUAL TABLE messages_fts USING fts5(content)")
        conn.execute("INSERT INTO messages_fts(rowid, content) SELECT id, content FROM messages")
        hits = fetch_candidates(conn, "forecast", ["parley"], 50)
        assert sorted(h[2] for h in hits) == ["The forecast says rain.", "what about the forecast"]
        assert fetch_candidates(conn, "SILENT", ["parley"], 50) == []


def test_a_hidden_row_cannot_be_pinned_into_view(db, tmp_path):
    path = fx.make_state_db(tmp_path / "state.db", "hermes_1_0_7")
    rid = fx.add_row(path, "assistant", "a held draft", BASE_TS + 1, display_kind="hidden")
    vis = fx.add_row(path, "assistant", "a real reply", BASE_TS + 2)
    state.upsert_msg_link(db, id="msg_v", chat_id=CHAT, role="assistant", content="a real reply",
                          agent_row_id=str(vis))
    state.upsert_msg_link(db, id=f"legacy:{rid}", chat_id=CHAT, role="assistant", content="a held draft",
                          agent_row_id=str(rid))
    probe = [{"chatId": CHAT, "msgId": str(rid), "role": "assistant", "text": "a held draft"},
             {"chatId": CHAT, "msgId": f"legacy:{rid}", "role": "assistant", "text": "a held draft"},
             {"chatId": CHAT, "msgId": "msg_v", "role": "assistant", "text": "a real reply"},
             {"chatId": CHAT, "msgId": "msg_s", "role": "assistant", "text": "[SILENT]"}]
    assert state.hidden_pin_keys(db, path, probe) == {
        (CHAT, str(rid)), (CHAT, f"legacy:{rid}"), (CHAT, "msg_s")}
    # Pins stored before this change are filtered on read.
    for p in probe:
        state.upsert_pin(db, chat_id=CHAT, msg_id=p["msgId"], role=p["role"], text=p["text"])
    assert [p["msgId"] for p in state.list_pins(db, CHAT, state_db_path=path)] == ["msg_v"]
    # Without a state.db only the text verdict applies (never an error).
    assert {p["msgId"] for p in state.list_pins(db, CHAT)} == {str(rid), f"legacy:{rid}", "msg_v"}


def test_the_legacy_schema_without_display_columns_still_reads_and_filters(db, tmp_path):
    path = fx.make_state_db(tmp_path / "state.db", "legacy")
    assert not fx.has_display(path)
    fx.seed_normal_conversation(state, db, path)
    fx.add_row(path, "assistant", "[SILENT]", BASE_TS + 6.5)
    got = _readers(db, path)
    golden = _golden()["legacy"]
    assert got["v2"] == golden["v2_tail"]["items"]
    assert got["v3"] == golden["v3_tail"]["items"]
    assert unread._compute_unread_uncached(db=db, state_db_path=path, source="parley") == golden["unread"]
    with linker._connect_state_ro(path) as conn:
        assert all(r["display_kind"] is None for r in linker._window_rows(conn, CHAT, "parley", 0, 99))


# ── notice rows through v3 ─────────────────────────────────────────────

@pytest.mark.parametrize("kind,meta,label", [
    ("internal_notification", None, "Background process finished"),
    ("process_complete", {"display_text": "sleep 25 finished"}, "sleep 25 finished"),
    ("async_delegation_complete", None, "Background task finished"),
    ("plugin_card", {"display_text": "Build passed"}, "Build passed"),
    ("personality_switch", None, "Personality changed"),
])
def test_notice_rows_render_as_hermes_origin_through_v3_like_v2(db, tmp_path, kind, meta, label):
    path = fx.make_state_db(tmp_path / "state.db", "hermes_1_0_7")
    t = BASE_TS
    u = fx.add_row(path, "user", "Sleep 25 then say BANANA", t + 1)
    n = fx.add_row(path, "user", NOTICE, t + 2, display_kind=kind, display_metadata=meta)
    state.upsert_msg_link(db, id="umsg_1", chat_id=CHAT, role="user", content="Sleep 25 then say BANANA",
                          agent_row_id=str(u), created_at=t + 1)
    state.upsert_msg_link(db, id=f"legacy:{n}", chat_id=CHAT, role="user", content=NOTICE,
                          agent_row_id=str(n), created_at=t + 2)
    v2 = _items(state.list_messages_for_chat_with_state_db_source(db, path, CHAT, "parley"))
    v3 = _items(state.list_messages_for_chat_v3(db, path, CHAT))
    assert v3 == v2, "v3 serves the notice exactly as v2 does"
    notice = v3[1]
    assert notice["origin"] == "hermes" and notice["display_kind"] == kind
    assert notice["display_text"] == label
    assert "__HERMES_" not in notice["content"]
    assert notice["content"].startswith("[IMPORTANT: Background process proc_5c1e completed normally")
    # Nor is it unread (user role) — and the user's own row is untouched.
    assert v3[0]["content"] == "Sleep 25 then say BANANA" and "origin" not in v3[0]
