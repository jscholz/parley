"""Inline artifact cards (parley_artifacts.py, docs/ARTIFACTS.md).

A document shown in a chat and a meeting recorded in it are durable
transcript rows: msg_links role 'notification', kind 'artifact', never
linked to a state.db row, with the structured part in ``artifacts``.
Pinned here:

  * the row and its ``artifact`` object, served by the v2 read (state.db
    bodies) and the v3 read (parley.db bodies), addressable by ``around``;
  * create-or-reuse: a repeated showing updates the card until the user
    says something, then the next showing makes a new card;
  * a replayed doc_show (the plugin's event ring re-sends recent ones to
    a restarted proxy) never makes a second card;
  * meetings: one card per capture — live, finished, moved, withdrawn,
    restored, purged;
  * where the card sorts in a real turn (user → tool call → doc_show →
    final), on both reads, with the clocks the plugin really uses;
  * what a card must NOT do: count as unread, enter the activity pane,
    push, match a search, write state.db, survive its chat.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from types import SimpleNamespace

import pytest

from ..parley_db import ParleyDB
from .. import parley_artifacts as art
from .. import parley_chat_migration as migration
from .. import parley_route_items as route
from .. import parley_state as state
from .. import parley_turn_linker as linker
from ..parley_unread import compute_unread, invalidate_unread_cache


CHAT = "a47e0c11-artifact-rows-test"
OTHER = "b58f1d22-artifact-rows-other"
SESSION = "20261214_000000_art"
SRC = "parley"
BASE = 1_797_000_000.0
DOC = "9c1f02ab"


@pytest.fixture
def db(tmp_path):
    db = ParleyDB(tmp_path / "parley.db")
    yield db
    db.close()


@pytest.fixture
def state_db(tmp_path):
    path = tmp_path / "state.db"
    conn = sqlite3.connect(str(path))
    conn.executescript(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT,
            system_prompt TEXT, parent_session_id TEXT, started_at REAL NOT NULL,
            title TEXT
        );
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
            role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT,
            tool_name TEXT, timestamp REAL NOT NULL, platform_message_id TEXT,
            active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0
        );
        CREATE VIRTUAL TABLE messages_fts USING fts5(content);
        CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, content) VALUES (new.id, COALESCE(new.content, ''));
        END;
        """
    )
    conn.execute(
        "INSERT INTO sessions (id, source, user_id, started_at) VALUES (?, ?, ?, ?)",
        (SESSION, SRC, CHAT, BASE),
    )
    conn.commit()
    conn.close()
    return path


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    monkeypatch.setenv("PARLEY_RECONCILE_BG_DISABLED", "1")
    linker._compare_hwm.clear()
    route._last_reconcile_at.clear()
    invalidate_unread_cache()
    yield
    invalidate_unread_cache()


def _add_msg(state_db, role, content, ts, tool_calls=None, tool_name=None, tool_call_id=None):
    conn = sqlite3.connect(str(state_db))
    cur = conn.execute(
        "INSERT INTO messages (session_id, role, content, tool_name, tool_call_id, tool_calls, timestamp) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (SESSION, role, content, tool_name, tool_call_id, tool_calls, ts),
    )
    conn.commit()
    rowid = cur.lastrowid
    conn.close()
    return rowid


def _pin(db, row_id, ts):
    db.exec("UPDATE msg_links SET created_at = ?, updated_at = ? WHERE id = ?", (ts, ts, row_id))


def _user(db, msg_id, text, ts, chat=CHAT):
    state.record_envelope(db, {"type": "user_message", "chat_id": chat, "message_id": msg_id, "text": text})
    _pin(db, msg_id, ts)


def _show(db, *, at, now=None, chat=CHAT, doc=DOC, title="Q3 plan", **kw):
    """One doc_show as the proxy reports it: displayed_at → shown_at (s)."""
    return art.record_shown(
        db, chat_id=chat, doc_id=doc, title=title, fmt=kw.pop("fmt", "markdown"),
        path=kw.pop("path", "/w/q3-plan.md"), shown_at=at, now=at + 0.01 if now is None else now, **kw,
    )


def _v2(db, state_db, **kw):
    return state.list_messages_for_chat_with_state_db_source(db, state_db, CHAT, SRC, **kw)


def _v3(db, state_db, **kw):
    return state.list_messages_for_chat_v3(db, state_db, CHAT, **kw)


def _cards(items):
    return [it for it in items if it.get("kind") == "artifact"]


def _link_row(db, row_id):
    return db.fetchone("SELECT * FROM msg_links WHERE id = ?", (row_id,))


# ── the row ────────────────────────────────────────────────────────────


def test_created_at_is_explicit_and_never_moves(db):
    state.upsert_msg_link(db, id="art_x", chat_id=CHAT, role="notification",
                          content="one", created_at=BASE + 5.0)
    assert _link_row(db, "art_x")["created_at"] == BASE + 5.0
    state.upsert_msg_link(db, id="art_x", chat_id=CHAT, role="notification",
                          content="two", created_at=BASE + 900.0)
    row = _link_row(db, "art_x")
    assert row["content"] == "two"
    assert row["created_at"] == BASE + 5.0, "an update must not move the row"
    # Every other writer is unchanged: no created_at → now.
    before = time.time()
    state.upsert_msg_link(db, id="umsg_now", chat_id=CHAT, role="user", content="hi")
    assert _link_row(db, "umsg_now")["created_at"] >= before


def test_showing_a_document_writes_the_card_row(db):
    r = _show(db, at=BASE + 10.0)
    assert r["created"] is True and r["cause"] == "created"
    assert art.ARTIFACT_ID_RE.match(r["artifact_id"])
    row = _link_row(db, r["artifact_id"])
    assert dict(row) | {"updated_at": 0} == {
        "id": r["artifact_id"], "chat_id": CHAT, "role": "notification",
        "content": "📄 **Q3 plan**", "kind": "artifact", "tool_name": None,
        "tool_call_id": None, "tool_calls": None, "created_at": BASE + 10.0,
        "updated_at": 0, "status": "final", "agent_row_id": None, "origin": None, "live_ask": None, "job_json": None,
    }


def test_fallback_text_is_plain_and_escapes_markdown(db):
    r = _show(db, at=BASE + 10.0, title="notes_v2 *draft* [x]")
    content = _link_row(db, r["artifact_id"])["content"]
    assert content == "📄 **notes\\_v2 \\*draft\\* \\[x\\]**"
    assert "](" not in content and "http" not in content


def test_messages_api_serves_the_card_on_both_reads(db, state_db):
    u = _add_msg(state_db, "user", "show me the plan", BASE + 1.0)
    _user(db, "umsg_1", "show me the plan", BASE + 1.0)
    f = _add_msg(state_db, "assistant", "Here it is.", BASE + 20.0)
    state.record_envelope(db, {"type": "reply_final", "chat_id": CHAT, "message_id": "msg_1", "text": "Here it is."})
    _pin(db, "msg_1", BASE + 20.0)
    r = _show(db, at=BASE + 10.0)

    expected = {
        "id": int((BASE + 10.0) * 1000), "object": "message", "role": "notification",
        "content": "📄 **Q3 plan**", "created_at": int(BASE + 10.0),
        "parley_id": r["artifact_id"], "kind": "artifact",
        "artifact": {"doc_id": DOC, "title": "Q3 plan", "format": "markdown", "path": "/w/q3-plan.md"},
    }
    v2 = _v2(db, state_db)["items"]
    assert _cards(v2) == [expected]
    assert [it["id"] for it in v2 if it["id"] in (u, f)] == [u, f]
    # (Before the linker pairs them, the envelope copies of the user
    # message and the reply serve beside the state rows — unrelated to
    # cards; the client collapses them.)
    roles = [it["role"] for it in v2]
    assert roles.index("notification") > roles.index("user")
    assert roles.index("notification") < roles.index("assistant"), "between the user message and the reply"

    assert migration.backfill_chat_sync(db, state_db, CHAT, SRC)["migrated"] is True
    v3 = _v3(db, state_db)["items"]
    assert _cards(v3) == [expected]
    assert json.dumps(_cards(v3)) == json.dumps(_cards(v2)), "byte-identical on both reads"
    assert [it["role"] for it in v3] == ["user", "notification", "assistant"]


def test_around_finds_the_card_by_its_id_on_both_reads(db, state_db):
    for i in range(60):
        _add_msg(state_db, "user", f"q{i}", BASE + i * 10)
        _user(db, f"umsg_{i}", f"q{i}", BASE + i * 10)
    r = _show(db, at=BASE + 305.0, now=BASE + 700.0)
    v2 = state.list_messages_around_for_chat_with_state_db_source(
        db, state_db, CHAT, SRC, target=r["artifact_id"], limit=6)
    assert v2["target_found"] is True
    assert r["artifact_id"] in [it.get("parley_id") for it in v2["items"]]
    assert v2["has_more"] is True and v2["has_more_newer"] is True

    assert migration.backfill_chat_sync(db, state_db, CHAT, SRC)["migrated"] is True
    v2 = state.list_messages_around_for_chat_with_state_db_source(
        db, state_db, CHAT, SRC, target=r["artifact_id"], limit=6)
    v3 = state.list_messages_around_for_chat_v3(db, state_db, CHAT, target=r["artifact_id"], limit=6)
    assert v3["target_found"] is True
    assert v3 == v2, "the same window, row for row, on both reads"
    card = next(it for it in v3["items"] if it.get("parley_id") == r["artifact_id"])
    assert card["artifact"]["doc_id"] == DOC


def test_single_item_route_carries_the_artifact(db):
    r = _show(db, at=BASE + 10.0)
    adapter = SimpleNamespace(_parley_db=db, _check_http_auth=lambda req: True)
    req = SimpleNamespace(match_info={"id": f"parley:{CHAT}", "item_id": r["artifact_id"]})
    body = json.loads(asyncio.run(route.handle_get_item(adapter, req)).text)
    assert body["role"] == "notification" and body["kind"] == "artifact"
    assert body["artifact"] == {"doc_id": DOC, "title": "Q3 plan", "format": "markdown", "path": "/w/q3-plan.md"}


def test_a_card_in_a_chat_with_no_agent_session_still_serves(db, state_db):
    """A meeting's minted chat holds nothing but its card until the first
    turn: the read must serve it, not 404 the chat."""
    r = art.sync_capture(db, capture_id="cap_1", chat_id=OTHER, present=True,
                         title="Standup", live=True, started_at=BASE, now=BASE + 3.0)
    items = state.list_messages_for_chat_with_state_db_source(db, state_db, OTHER, SRC)["items"]
    assert [it["parley_id"] for it in items] == [r["artifact_id"]]


# ── create or reuse ────────────────────────────────────────────────────


def test_repeated_showing_updates_the_same_card_until_the_user_speaks(db):
    _user(db, "umsg_1", "open the plan", BASE + 1.0)
    first = _show(db, at=BASE + 10.0)
    again = _show(db, at=BASE + 40.0, title="Q3 plan (rev 2)", fmt="html")
    assert again == {"artifact_id": first["artifact_id"], "created": False, "cause": "updated", "chat_id": CHAT}
    row = _link_row(db, first["artifact_id"])
    assert row["created_at"] == BASE + 10.0, "the card stays where it was first shown"
    assert row["content"] == "📄 **Q3 plan (rev 2)**"
    rec = db.fetchone("SELECT title, format FROM artifacts WHERE id = ?", (first["artifact_id"],))
    assert (rec["title"], rec["format"]) == ("Q3 plan (rev 2)", "html")
    assert db.fetchone("SELECT COUNT(*) AS n FROM artifacts")["n"] == 1

    # An identical showing changes nothing.
    assert _show(db, at=BASE + 50.0, title="Q3 plan (rev 2)", fmt="html")["cause"] == "unchanged"

    # The user says something; the document comes up again → a new card,
    # and the old one is left alone.
    _user(db, "umsg_2", "and the budget?", BASE + 100.0)
    later = _show(db, at=BASE + 130.0, title="Q3 plan (rev 3)")
    assert later["created"] is True and later["artifact_id"] != first["artifact_id"]
    assert _link_row(db, later["artifact_id"])["created_at"] == BASE + 130.0
    assert _link_row(db, first["artifact_id"])["content"] == "📄 **Q3 plan (rev 2)**"
    assert _link_row(db, first["artifact_id"])["created_at"] == BASE + 10.0

    # And from there the NEW card is the one that updates.
    assert _show(db, at=BASE + 140.0, title="Q3 plan (rev 4)")["artifact_id"] == later["artifact_id"]


def test_user_message_in_another_chat_or_before_the_card_does_not_split(db):
    _user(db, "umsg_before", "open it", BASE + 1.0)
    first = _show(db, at=BASE + 10.0)
    _user(db, "umsg_other", "unrelated", BASE + 20.0, chat=OTHER)
    assert _show(db, at=BASE + 30.0)["artifact_id"] == first["artifact_id"]


def test_user_rows_imported_from_the_agent_store_count_too(db):
    """A user message that reached hermes some other way has no
    user_message envelope; reconcile imports it as legacy:<id> with the
    time hermes gave it — still 'the user said something since'."""
    first = _show(db, at=BASE + 10.0)
    state.insert_legacy_twin(db, CHAT, {"id": 41, "role": "user", "content": "from the terminal",
                                        "timestamp": BASE + 50.0})
    assert _show(db, at=BASE + 60.0)["created"] is True
    assert art.user_spoke_since(db, CHAT, BASE + 10.0) is True
    assert first["artifact_id"] is not None


def test_same_document_in_two_chats_is_two_cards(db):
    a = _show(db, at=BASE + 10.0)
    b = _show(db, at=BASE + 11.0, chat=OTHER)
    assert b["created"] is True and a["artifact_id"] != b["artifact_id"]


def test_replayed_doc_show_never_makes_a_second_card(db):
    """The plugin's /v1/events ring re-sends recent envelopes to a proxy
    that reconnects without a cursor (every proxy restart)."""
    _user(db, "umsg_1", "open the plan", BASE + 1.0)
    first = _show(db, at=BASE + 10.0)
    second = _show(db, at=BASE + 40.0, title="Q3 plan (rev 2)")
    _user(db, "umsg_2", "thanks", BASE + 100.0)
    # Proxy restarts ten minutes later; both doc_shows come round again.
    for at, title in ((BASE + 10.0, "Q3 plan"), (BASE + 40.0, "Q3 plan (rev 2)")):
        r = _show(db, at=at, title=title, now=BASE + 700.0)
        assert r == {"artifact_id": first["artifact_id"], "created": False, "cause": "unchanged", "chat_id": CHAT}
    assert second["artifact_id"] == first["artifact_id"]
    assert db.fetchone("SELECT COUNT(*) AS n FROM artifacts")["n"] == 1
    assert _link_row(db, first["artifact_id"])["content"] == "📄 **Q3 plan (rev 2)**", "not rolled back"


# ── placement ──────────────────────────────────────────────────────────


def test_a_live_card_never_sorts_before_rows_the_chat_already_holds(db):
    _user(db, "umsg_1", "open the plan", BASE + 10.0)
    # The clock that stamped displayed_at runs two seconds behind.
    r = _show(db, at=BASE + 8.0, now=BASE + 10.5)
    assert _link_row(db, r["artifact_id"])["created_at"] == pytest.approx(BASE + 10.001, abs=1e-4)


def test_a_future_stamp_is_pulled_back_to_now(db):
    r = _show(db, at=BASE + 500.0, now=BASE + 10.0)
    assert _link_row(db, r["artifact_id"])["created_at"] == BASE + 10.0


def test_a_meeting_card_sits_exactly_at_started_at(db):
    """Something landed in the chat between "create" and the recorder
    confirming: the card still marks when the meeting began."""
    _user(db, "umsg_1", "starting the meeting now", BASE + 2.0)
    r = art.sync_capture(db, capture_id="cap_now", chat_id=CHAT, present=True, title="Standup",
                         live=True, started_at=BASE, now=BASE + 4.0)
    assert _link_row(db, r["artifact_id"])["created_at"] == BASE


def test_a_backfilled_card_keeps_its_own_time(db):
    _user(db, "umsg_1", "much later", BASE + 9000.0)
    r = art.sync_capture(db, capture_id="cap_old", chat_id=CHAT, present=True, title="Old meeting",
                         live=False, started_at=BASE + 100.0, now=BASE + 9500.0)
    assert _link_row(db, r["artifact_id"])["created_at"] == BASE + 100.0


def _run_doc_turn(db, state_db, t0, *, displayed_at=None, tag="1"):
    """One real turn as each side stamps it.

    hermes stamps a message when it is created and flushes the tool-call
    row BEFORE the tool runs (agent/message_metadata.py,
    agent/turn_tool_round.py): user row just after the POST, assistant
    tool-call row when the model answered, tool row when the tool
    returned, final row at the end. The plugin stamps msg_links rows when
    the envelope goes out. display_doc stamps displayed_at inside the
    tool; the proxy reports the showing a few ms later.
    """
    call = f"call_doc_{tag}"
    _user(db, f"umsg_{tag}", f"show me the plan {tag}", t0)                      # POST /v1/responses
    ids = {"user": _add_msg(state_db, "user", f"show me the plan {tag}", t0 + 0.05)}
    ids["orch"] = _add_msg(
        state_db, "assistant", "", t0 + 2.00,
        tool_calls=json.dumps([{"id": call, "function": {"name": "display_doc", "arguments": "{}"}}]))
    state.record_envelope(db, {"type": "tool_call", "chat_id": CHAT, "call_id": call,
                               "tool_name": "display_doc", "args": {"path": "/w/q3-plan.md"}})
    _pin(db, f"tc:{call}", t0 + 2.01)
    shown = t0 + 2.03 if displayed_at is None else displayed_at
    card = _show(db, at=shown, now=t0 + 2.04, title=f"Plan {tag}", doc=f"doc{tag}")
    ids["tool"] = _add_msg(state_db, "tool", '{"success": true}', t0 + 2.06,
                           tool_call_id=call, tool_name="display_doc")
    state.record_envelope(db, {"type": "tool_result", "chat_id": CHAT, "call_id": call,
                               "tool_name": "display_doc", "result": '{"success": true}'})
    _pin(db, f"tr:{call}", t0 + 2.07)
    ids["final"] = _add_msg(state_db, "assistant", f"There is the plan {tag}.", t0 + 4.00)
    state.record_envelope(db, {"type": "reply_final", "chat_id": CHAT, "message_id": f"msg_{tag}",
                               "text": f"There is the plan {tag}."})
    _pin(db, f"msg_{tag}", t0 + 4.02)
    ids["card"] = card["artifact_id"]
    return ids


def _order(items):
    """Position of each row by what it is, for one-turn-per-tag fixtures."""
    out = {}
    for i, it in enumerate(items):
        if it.get("kind") == "artifact":
            out[("card", it["artifact"]["title"][-1])] = i
        elif it["role"] == "user":
            out[("user", it["content"][-1])] = i
        elif it["role"] == "tool":
            out[("tool", it["tool_call_id"][-1])] = i
        elif it["role"] == "assistant" and it.get("tool_calls"):
            out[("orch", json.loads(it["tool_calls"])[0]["id"][-1])] = i
        elif it["role"] == "assistant":
            out[("final", it["content"][-2])] = i
    return out


@pytest.mark.parametrize("skew", [0.0, -3.0], ids=["same-clock", "display-clock-3s-behind"])
def test_card_sorts_inside_its_turn_on_both_reads(db, state_db, skew):
    """REQUIRED ordering check: user → tool call → doc_show → final. The
    card must come after the user message and the tool call that caused
    it, before the reply that follows, and never drift into the turn
    before — also when display_doc's clock is behind the plugin's."""
    _run_doc_turn(db, state_db, BASE, tag="1")
    t1 = BASE + 60.0
    _run_doc_turn(db, state_db, t1, tag="2", displayed_at=t1 + 2.03 + skew)

    def check(items, label):
        o = _order(items)
        for tag in ("1", "2"):
            assert o[("user", tag)] < o[("orch", tag)] < o[("card", tag)] < o[("final", tag)], (label, tag, o)
        assert o[("final", "1")] < o[("user", "2")] < o[("card", "2")], (label, o)
        assert len(_cards(items)) == 2, label

    # Mid-flight view of the v2 read: nothing linked yet. (The user row
    # serves twice until the linker pairs it — pre-existing, the client
    # collapses the twin — so judge order on the state copy.)
    check([it for it in _v2(db, state_db)["items"] if not str(it.get("parley_id", "")).startswith(("umsg_", "tr:", "msg_"))],
          "v2 unlinked")
    assert migration.backfill_chat_sync(db, state_db, CHAT, SRC)["migrated"] is True
    check(_v2(db, state_db)["items"], "v2 linked")
    v3 = _v3(db, state_db)["items"]
    check(v3, "v3")
    # v3 orders by the frozen (created_at, rowid) of msg_links alone: the
    # card sits after the tool call it came from and before its result.
    o = _order(v3)
    assert o[("orch", "2")] < o[("card", "2")] < o[("tool", "2")]


def test_bounded_read_does_not_pull_far_away_cards_into_the_page(db, state_db):
    """A v2 page holds a bounded slice of the state.db history. A card
    far outside that slice must not be served on it (its id would become
    the page cursor and skip the history in between)."""
    old = _show(db, at=BASE + 5.0, doc="old00001", title="Old doc")
    n = state.ITEMS_FETCH_ELISION_MARGIN + 30
    for i in range(n):
        # Mostly rows the read hides, so the surviving page is SHORTER
        # than `limit` — the case where an out-of-window row used to leak.
        hidden = i % 10 != 0
        _add_msg(state_db, "user",
                 "[CONTEXT COMPACTION] seed" if hidden else f"real {i}", BASE + 100.0 + i)
    recent = _show(db, at=BASE + 100.0 + n - 5 + 0.5, doc="new00001", title="New doc",
                   now=BASE + 100.0 + n)
    limit = 20
    page = _v2(db, state_db, limit=limit)
    ids = [it.get("parley_id") for it in page["items"]]
    assert len(ids) < limit, "fixture: the page must come back short"
    assert recent["artifact_id"] in ids
    assert old["artifact_id"] not in ids
    assert page["first_id"] != int((BASE + 5.0) * 1000)
    # …and the old card is still reachable: the whole-history read has it.
    full = state.list_messages_around_for_chat_with_state_db_source(
        db, state_db, CHAT, SRC, target=old["artifact_id"], limit=6)
    assert full["target_found"] is True


# ── meetings ───────────────────────────────────────────────────────────


def _cap(db, **kw):
    args = dict(capture_id="cap_1797_abc", chat_id=CHAT, present=True, title="Meeting 2026-12-14 10:30",
                live=True, doc_id="cafe0001", path="/captures/cap_1797_abc/transcript.md",
                started_at=BASE, now=BASE + 4.0)
    args.update(kw)
    return art.sync_capture(db, **args)


def _cap_show(db, *, at, title, live=None, chat=CHAT, **kw):
    return art.record_shown(
        db, chat_id=chat, doc_id="cafe0001", title=title, fmt="markdown",
        path="/captures/cap_1797_abc/transcript.md", source="capture",
        capture_id="cap_1797_abc", live=live, shown_at=at, started_at=BASE, now=at + 0.01, **kw)


def test_recording_start_makes_one_live_card_at_started_at(db, state_db):
    r = _cap(db)
    assert r["cause"] == "created" and r["chat_id"] == CHAT
    row = _link_row(db, r["artifact_id"])
    assert (row["role"], row["kind"], row["status"], row["created_at"]) == ("notification", "artifact", "final", BASE)
    assert row["content"] == "🎙️ **Meeting 2026-12-14 10:30**"
    card = _cards(_v2(db, state_db)["items"])[0]
    assert card["artifact"] == {
        "doc_id": "cafe0001", "title": "Meeting 2026-12-14 10:30", "format": "markdown",
        "path": "/captures/cap_1797_abc/transcript.md", "source": "capture",
        "capture_id": "cap_1797_abc", "live": True,
    }
    assert _cap(db)["cause"] == "unchanged", "a retried activation is the same card"


def test_transcript_pushes_update_the_one_card_whatever_the_user_says(db, state_db):
    r = _cap(db)
    for i in range(1, 4):
        _user(db, f"umsg_{i}", "a note during the meeting", BASE + i * 20 - 1)
        s = _cap_show(db, at=BASE + i * 20, title="Meeting 2026-12-14 10:30 (live)")
        assert s["artifact_id"] == r["artifact_id"] and s["created"] is False
    done = _cap_show(db, at=BASE + 1800.0, title="Pricing review with Dana")
    assert done == {"artifact_id": r["artifact_id"], "created": False, "cause": "updated", "chat_id": CHAT}
    assert db.fetchone("SELECT COUNT(*) AS n FROM artifacts")["n"] == 1
    card = _cards(_v2(db, state_db)["items"])[0]
    assert card["artifact"]["title"] == "Pricing review with Dana"
    assert card["artifact"]["live"] is False
    assert card["created_at"] == int(BASE), "still at the start of the meeting"
    assert card["content"] == "🎙️ **Pricing review with Dana**"


def test_live_flag_from_title_suffix_or_explicit(db):
    assert art.split_live_title("Standup (live)", None, is_capture=True) == ("Standup", True)
    assert art.split_live_title("Standup", None, is_capture=True) == ("Standup", False)
    assert art.split_live_title("Standup (live)", False, is_capture=True) == ("Standup", False)
    # Not a meeting: the words are part of the title.
    assert art.split_live_title("Jazz (live)", None, is_capture=False) == ("Jazz (live)", False)


def test_a_stale_live_push_does_not_reopen_a_finished_card(db):
    r = _cap(db)
    _cap_show(db, at=BASE + 1800.0, title="Pricing review")
    late = _cap_show(db, at=BASE + 900.0, title="Meeting 2026-12-14 10:30 (live)")
    assert late["cause"] == "unchanged"
    rec = db.fetchone("SELECT title, live FROM artifacts WHERE id = ?", (r["artifact_id"],))
    assert (rec["title"], rec["live"]) == ("Pricing review", 0)


def test_relinking_moves_the_card(db, state_db):
    r = _cap(db)
    moved = _cap(db, chat_id=OTHER, live=False)
    assert moved["cause"] == "moved" and moved["previous_chat_id"] == CHAT and moved["chat_id"] == OTHER
    assert moved["artifact_id"] == r["artifact_id"]
    assert _cards(_v2(db, state_db)["items"]) == []
    row = _link_row(db, r["artifact_id"])
    assert (row["chat_id"], row["created_at"]) == (OTHER, BASE)
    assert db.fetchone("SELECT chat_id FROM artifacts WHERE id = ?", (r["artifact_id"],))["chat_id"] == OTHER


def test_discard_withdraws_and_restore_brings_back_the_same_card(db, state_db):
    r = _cap(db)
    gone = _cap(db, present=False)
    assert gone == {"artifact_id": r["artifact_id"], "cause": "removed", "chat_id": CHAT}
    assert _link_row(db, r["artifact_id"]) is None
    assert _cards(_v2(db, state_db)["items"]) == []
    assert _cap(db, present=False)["cause"] == "none", "idempotent"
    # A late transcript push for a discarded capture must not resurrect it.
    assert _cap_show(db, at=BASE + 50.0, title="Meeting (live)")["artifact_id"] is None
    assert _link_row(db, r["artifact_id"]) is None

    back = _cap(db, live=False, title="Restored meeting")
    assert back["cause"] == "restored" and back["artifact_id"] == r["artifact_id"]
    row = _link_row(db, r["artifact_id"])
    assert (row["created_at"], row["content"], row["status"]) == (BASE, "🎙️ **Restored meeting**", "final")
    assert _cards(_v2(db, state_db)["items"])[0]["artifact"]["live"] is False


def test_unlinking_the_chat_withdraws_the_card_and_relinking_restores_it(db):
    r = _cap(db)
    assert _cap(db, chat_id=None)["cause"] == "removed"
    back = _cap(db, chat_id=OTHER, live=False)
    assert back["artifact_id"] == r["artifact_id"] and back["cause"] == "restored"
    assert _link_row(db, r["artifact_id"])["chat_id"] == OTHER


def test_purge_forgets_the_card(db):
    r = _cap(db)
    assert art.sync_capture(db, capture_id="cap_1797_abc", chat_id=None, present=False, purge=True)["cause"] == "removed"
    assert _link_row(db, r["artifact_id"]) is None
    assert db.fetchone("SELECT COUNT(*) AS n FROM artifacts")["n"] == 0


def test_no_chat_no_card(db):
    assert _cap(db, chat_id=None) == {"artifact_id": None, "cause": "none", "chat_id": None}
    assert db.fetchone("SELECT COUNT(*) AS n FROM artifacts")["n"] == 0


def test_meetings_from_before_cards_get_none_unless_asked(db):
    """No implicit backfill: a rename or a storage sweep of an old meeting
    reaches here as create=False / a not-live transcript push."""
    assert _cap(db, create=False, live=False)["cause"] == "none"
    assert _cap_show(db, at=BASE + 99999.0, title="Old meeting")["artifact_id"] is None
    assert db.fetchone("SELECT COUNT(*) AS n FROM artifacts")["n"] == 0
    # While it is still recording, a push makes the card the start missed
    # (the plugin was down when the recording began) — at started_at.
    live = _cap_show(db, at=BASE + 45.0, title="Standup (live)")
    assert live["created"] is True
    assert _link_row(db, live["artifact_id"])["created_at"] == pytest.approx(BASE, abs=0.01)
    # The explicit backfill (create=True) is idempotent on top of that.
    assert _cap(db, live=True, title="Standup")["artifact_id"] == live["artifact_id"]


# ── jump back ──────────────────────────────────────────────────────────


def test_lookup_returns_the_most_recent_card_per_document_and_capture(db):
    first = _show(db, at=BASE + 10.0)
    _user(db, "umsg_1", "later", BASE + 50.0)
    second = _show(db, at=BASE + 60.0)
    other_chat = _show(db, at=BASE + 70.0, chat=OTHER)
    cap = _cap(db)
    withdrawn = art.sync_capture(db, capture_id="cap_gone", chat_id=CHAT, present=True, title="Gone",
                                 started_at=BASE, now=BASE + 1.0)
    art.sync_capture(db, capture_id="cap_gone", chat_id=CHAT, present=False)
    found = art.lookup(db, doc_ids=[DOC, "nope", DOC], capture_ids=["cap_1797_abc", "cap_gone", "cap_unknown"])
    assert found["docs"] == {DOC: {"artifact_id": other_chat["artifact_id"], "chat_id": OTHER,
                                   "created_at": pytest.approx(BASE + 70.0, abs=1e-4)}}
    assert found["captures"] == {"cap_1797_abc": {"artifact_id": cap["artifact_id"], "chat_id": CHAT,
                                                 "created_at": BASE}}
    assert first["artifact_id"] != second["artifact_id"] and withdrawn["artifact_id"]


# ── HTTP ───────────────────────────────────────────────────────────────


class _Req:
    def __init__(self, body):
        self._body = body

    async def json(self):
        return self._body


def _ctx(db, authed=True):
    emitted = []
    return SimpleNamespace(
        db=db, check_http_auth=lambda r: authed,
        emit_envelope=emitted.append, send_envelope=emitted.append,
        dispatcher=SimpleNamespace(dispatch_envelope=lambda *a, **k: emitted.append(("push", a))),
        emitted=emitted,
    )


def _post(handler, ctx, body):
    resp = asyncio.run(handler(ctx, _Req(body)))
    return resp.status, (json.loads(resp.text) if resp.status == 200 else resp.text)


def test_show_route_accepts_what_the_proxy_sends(db):
    ctx = _ctx(db)
    now_ms = int(time.time() * 1000)
    status, body = _post(art.handle_show, ctx, {
        "chat_id": f"parley:{CHAT}", "doc_id": DOC, "title": "Q3 plan", "format": "markdown",
        "path": "/w/q3-plan.md", "displayed_at": now_ms,
    })
    assert status == 200 and body["created"] is True and body["chat_id"] == CHAT
    row = _link_row(db, body["artifact_id"])
    assert row["chat_id"] == CHAT, "keyed by the bare chat id, like every msg_links row"
    assert abs(row["created_at"] - now_ms / 1000.0) < 1.0
    assert _post(art.handle_show, ctx, {"chat_id": CHAT})[0] == 400
    assert _post(art.handle_show, _ctx(db, authed=False), {"chat_id": CHAT, "doc_id": DOC})[0] == 401


def test_capture_and_lookup_routes(db):
    ctx = _ctx(db)
    status, made = _post(art.handle_capture, ctx, {
        "capture_id": "cap_9", "chat_id": CHAT, "present": True, "title": "Standup",
        "live": True, "doc_id": "cafe0009", "started_at": int((time.time() - 3) * 1000),
    })
    assert status == 200 and made["cause"] == "created"
    status, found = _post(art.handle_lookup, ctx, {"capture_ids": ["cap_9"], "doc_ids": ["cafe0009"]})
    assert status == 200
    assert found["captures"]["cap_9"]["artifact_id"] == made["artifact_id"]
    assert found["docs"]["cafe0009"]["chat_id"] == CHAT
    assert _post(art.handle_capture, ctx, {"chat_id": CHAT})[0] == 400


def test_routes_are_registered_under_the_artifacts_family():
    from .. import parley_capabilities as caps

    class _Router:
        def __init__(self):
            self.paths = []

        def add_post(self, path, handler):
            self.paths.append(path)

    app = SimpleNamespace(router=_Router())
    art.register_artifact_routes(app, SimpleNamespace())
    assert sorted(app.router.paths) == ["/v1/artifacts/capture", "/v1/artifacts/lookup", "/v1/artifacts/show"]
    assert caps.families_for_paths(app.router.paths) == ["artifacts"]


# ── what a card must not do ────────────────────────────────────────────


def test_a_card_emits_nothing_and_pushes_nothing(db):
    """No envelope leaves the plugin for a card — in particular never a
    `notification`, which would persist an assistant row, write state.db
    and push."""
    ctx = _ctx(db)
    _post(art.handle_show, ctx, {"chat_id": CHAT, "doc_id": DOC, "title": "Q3 plan"})
    _post(art.handle_capture, ctx, {"capture_id": "cap_9", "chat_id": CHAT, "present": True, "title": "Standup"})
    _post(art.handle_capture, ctx, {"capture_id": "cap_9", "chat_id": CHAT, "present": False})
    assert ctx.emitted == []
    assert db.fetchone("SELECT COUNT(*) AS n FROM activity_items")["n"] == 0
    assert state.list_activity_items(db) == []


def test_a_card_never_writes_the_agent_store(db, state_db):
    before = state_db.read_bytes()
    _show(db, at=BASE + 10.0)
    _cap(db)
    _cap(db, present=False)
    assert state_db.read_bytes() == before
    conn = sqlite3.connect(str(state_db))
    assert conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 0
    conn.close()


def test_a_card_is_not_unread(db, state_db):
    _add_msg(state_db, "user", "hi", BASE + 1.0)
    state.mark_seen(db, CHAT, now=BASE + 2.0)
    invalidate_unread_cache()
    base = compute_unread(db=db, state_db_path=state_db, source="parley")
    _show(db, at=BASE + 10.0)
    _cap(db, started_at=BASE + 20.0, now=BASE + 21.0)
    invalidate_unread_cache()
    after = compute_unread(db=db, state_db_path=state_db, source="parley")
    assert after == base
    assert after["total"] == 0
    # Control: the same row as an assistant reply WOULD count — the role
    # is what keeps a card out.
    state.record_envelope(db, {"type": "reply_final", "chat_id": CHAT, "message_id": "msg_ctl", "text": "x"})
    invalidate_unread_cache()
    assert compute_unread(db=db, state_db_path=state_db, source="parley")["total"] == 1


def test_reconcile_and_linker_leave_a_card_alone(db, state_db):
    _add_msg(state_db, "user", "show me", BASE + 1.0)
    _user(db, "umsg_1", "show me", BASE + 1.0)
    # An assistant row whose text equals the card's fallback text: the
    # content link pass must not pair the card with it.
    twin = _add_msg(state_db, "assistant", "📄 **Q3 plan**", BASE + 20.0)
    r = _show(db, at=BASE + 10.0)
    assert migration.backfill_chat_sync(db, state_db, CHAT, SRC)["migrated"] is True
    state.reconcile_from_state_db(db, state_db, CHAT, SRC)
    row = _link_row(db, r["artifact_id"])
    assert row is not None and row["agent_row_id"] is None and row["role"] == "notification"
    assert db.fetchone("SELECT id FROM msg_links WHERE agent_row_id = ?", (str(twin),))["id"] == f"legacy:{twin}"
    assert len(_cards(_v3(db, state_db)["items"])) == 1


def test_search_does_not_match_a_card_title(db, state_db):
    """Decision: cards are not searched for now. Message search reads the
    agent's store only, and a card is never in it (the document itself is
    found through the Artifacts search of the doc cache)."""
    from .. import parley_route_conversations as conv
    from .. import parley_search as ps
    _add_msg(state_db, "user", "please show the roadmap", BASE + 1.0)
    _show(db, at=BASE + 10.0, title="Zeppelin maintenance handbook")
    conv.invalidate_summaries_cache()
    adapter = SimpleNamespace(_state_db_path=state_db, _parley_db=db)
    sessions, hits = ps.search_conversations(adapter, "zeppelin", 20, ("parley",))
    assert sessions == [] and hits == []
    sessions, hits = ps.search_conversations(adapter, "roadmap", 20, ("parley",))
    assert [h["snippet"] for h in hits] == ["please show the roadmap"]


def test_deleting_a_chat_purges_its_cards(db, state_db, legacy_hermes):
    from .. import parley_route_conversations as conv
    mine = _show(db, at=BASE + 10.0)
    cap = _cap(db)
    theirs = _show(db, at=BASE + 11.0, chat=OTHER)
    adapter = SimpleNamespace(_state_db_path=state_db, _parley_db=db)
    assert conv.delete_conversation_sync(adapter, CHAT) == "ok"
    for table in ("msg_links", "artifacts"):
        assert db.fetchone(f"SELECT COUNT(*) AS n FROM {table} WHERE chat_id = ?", (CHAT,))["n"] == 0
        assert db.fetchone(f"SELECT COUNT(*) AS n FROM {table} WHERE chat_id = ?", (OTHER,))["n"] == 1
    assert art.lookup(db, doc_ids=[DOC], capture_ids=["cap_1797_abc"]) == {
        "docs": {DOC: {"artifact_id": theirs["artifact_id"], "chat_id": OTHER, "created_at": BASE + 11.0}},
        "captures": {},
    }
    assert mine["artifact_id"] and cap["artifact_id"]


def test_schema_is_added_to_an_existing_database(tmp_path):
    """Migration: opening a parley.db from before cards existed adds the
    table and leaves the rows it had."""
    path = tmp_path / "old" / "parley.db"
    path.parent.mkdir()
    conn = sqlite3.connect(str(path))
    conn.executescript(
        "CREATE TABLE msg_links (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, role TEXT NOT NULL, "
        "content TEXT NOT NULL, kind TEXT, tool_name TEXT, tool_call_id TEXT, created_at REAL NOT NULL, "
        "updated_at REAL NOT NULL, status TEXT NOT NULL DEFAULT 'final', agent_row_id TEXT);"
        "INSERT INTO msg_links (id, chat_id, role, content, created_at, updated_at) "
        "VALUES ('umsg_old', 'c', 'user', 'hello', 1.0, 1.0);"
    )
    conn.commit()
    conn.close()
    db = ParleyDB(path)
    try:
        assert db.fetchone("SELECT COUNT(*) AS n FROM artifacts")["n"] == 0
        assert db.fetchone("SELECT content FROM msg_links WHERE id = 'umsg_old'")["content"] == "hello"
        r = art.record_shown(db, chat_id="c", doc_id=DOC, title="Doc")
        assert _link_row(db, r["artifact_id"])["kind"] == "artifact"
    finally:
        db.close()
    ParleyDB(path).close()   # reopening is a no-op


# ── the bounded-read trim at a same-second page edge ───────────────────
#
# The v2 read trims envelope-only rows that sort past the far edge of a
# full state.db window. It compares (second, id) keys whose second parts
# are on different scales — a state.db row id against an epoch-millis
# stamp — so inside one second every envelope-only row sorts after every
# state.db row. That is the SAME key the merged sort and the cursor
# filters use, so the trim cannot disagree with them; these pin it where
# it would show: rows sharing the edge row's second.


def _dense_chat(db, state_db, seconds):
    """Every second holds three state.db rows, an unlinked user message
    and a card, so any window edge falls among same-second rows."""
    for s in range(seconds):
        t = BASE + 100 + s
        _add_msg(state_db, "user", f"u{s}", t + 0.10)
        _add_msg(state_db, "assistant", f"a{s}", t + 0.50)
        _add_msg(state_db, "assistant", f"b{s}", t + 0.90)
        _user(db, f"umsg_pending{s:03d}", f"pending {s}", t + 0.30)
        _show(db, at=t + 0.70, doc=f"d{s:07d}", title=f"Doc {s}", path=f"/w/{s}.md")


def _ident(it):
    return (it["id"], it.get("parley_id"))


# The margin also has to cover the state.db rows of the CURSOR's second
# that the SQL window re-fetches (three per second here); below that a
# page can come back short of `limit` and say "no more" — a property of
# the window budget, not of the trim.
@pytest.mark.parametrize("margin", [state.ITEMS_FETCH_ELISION_MARGIN, 3, 4])
@pytest.mark.parametrize("limit", [5, 6, 7, 20])
def test_paging_a_chat_whose_edges_fall_inside_a_second_serves_every_row_once(db, state_db, monkeypatch, margin, limit):
    monkeypatch.setattr(state, "ITEMS_FETCH_ELISION_MARGIN", margin)
    _dense_chat(db, state_db, 40)
    whole = state._build_chronological_items(db, state_db, CHAT, SRC)
    assert len(whole) == 200 and len(_cards(whole)) == 40

    # Backwards from the tail, as a chat open + "load earlier" does.
    page = _v2(db, state_db, limit=limit)
    older = list(page["items"])
    while page["has_more"]:
        page = _v2(db, state_db, limit=limit, before_id=page["first_id"])
        assert page["items"], "a page that says there is more must move"
        older = page["items"] + older
    assert [_ident(i) for i in older] == [_ident(i) for i in whole]

    # Forwards from the first row, as scrolling down from a jump does.
    newer = [whole[0]]
    cursor, more = whole[0]["id"], True
    while more:
        page = state.list_messages_after_for_chat_with_state_db_source(
            db, state_db, CHAT, SRC, after_id=cursor, limit=limit)
        assert page["items"]
        newer += page["items"]
        cursor, more = page["last_id"], page["has_more_newer"]
    assert [_ident(i) for i in newer] == [_ident(i) for i in whole]


def test_same_second_rows_at_the_older_edge_of_a_full_window_are_kept(db, state_db, monkeypatch):
    """Tail read whose page reaches the window's oldest state.db row (the
    rows in between are ones the read hides). An unlinked user message
    and a card in that row's second sort after it — inside the window —
    and are served, wherever in the second they really happened; a row
    one second earlier sorts before it and belongs to the older page."""
    monkeypatch.setattr(state, "ITEMS_FETCH_ELISION_MARGIN", 0)
    beyond = _add_msg(state_db, "user", "beyond the window", BASE + 50.10)
    edge = _add_msg(state_db, "assistant", "edge row", BASE + 50.80)
    for i in range(3):
        _add_msg(state_db, "user", "[CONTEXT COMPACTION] seed", BASE + 60.0 + i)
    last = _add_msg(state_db, "assistant", "latest", BASE + 70.0)
    _user(db, "umsg_sameSecond01", "sent in the edge second", BASE + 50.20)   # before the edge row in real time
    card = _show(db, at=BASE + 50.95)["artifact_id"]
    _user(db, "umsg_earlierSec01", "a second earlier", BASE + 49.90)

    def ids(page):
        return [it.get("parley_id") or it["id"] for it in page["items"]]

    page = _v2(db, state_db, limit=4)          # window = the newest 5 state rows: edge … latest
    assert ids(page) == [edge, "umsg_sameSecond01", card, last]
    # What sorts before the edge row is on the page before it, once.
    rest = _v2(db, state_db, limit=50, before_id=page["first_id"])
    assert ids(rest) == ["umsg_earlierSec01", beyond]
    whole = [it.get("parley_id") or it["id"] for it in state._build_chronological_items(db, state_db, CHAT, SRC)]
    assert ids(rest) + ids(page) == whole


def test_a_just_sent_message_in_the_newer_edge_second_waits_for_the_page_it_belongs_to(db, state_db, monkeypatch):
    """After-cursor read with a full window. An unlinked user message and
    a card in the same second as the window's newest state.db row sort
    after every state.db row of that second — including one this window
    did not reach — so they come with the next page, not this one, and
    are never lost. A window that reaches the tail trims nothing."""
    monkeypatch.setattr(state, "ITEMS_FETCH_ELISION_MARGIN", 0)
    first = _add_msg(state_db, "user", "start", BASE + 10.0)
    for i in range(3):
        _add_msg(state_db, "assistant", f"mid {i}", BASE + 20.0 + i)
    edge = _add_msg(state_db, "assistant", "edge row", BASE + 50.10)
    past = _add_msg(state_db, "assistant", "same second, past the window", BASE + 50.60)
    _user(db, "umsg_justSent0001", "just sent", BASE + 50.30)
    card = _show(db, at=BASE + 50.40)["artifact_id"]

    def after(cursor, limit):
        page = state.list_messages_after_for_chat_with_state_db_source(
            db, state_db, CHAT, SRC, after_id=cursor, limit=limit)
        return page, [it.get("parley_id") or it["id"] for it in page["items"]]

    page, ids = after(first, 3)                # window = the next 4 state rows, ending at `edge`
    assert "umsg_justSent0001" not in ids and card not in ids and past not in ids
    assert page["has_more_newer"] is True, "and the client is told to keep going"
    nxt, more = after(page["last_id"], 50)
    assert more == [edge, past, "umsg_justSent0001", card]
    assert nxt["has_more_newer"] is False

    # The ordinary delta poll (window not full) holds nothing back.
    _, tail = after(first, 50)
    assert tail[-4:] == [edge, past, "umsg_justSent0001", card]
