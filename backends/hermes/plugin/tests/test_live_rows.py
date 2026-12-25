"""Live voice call lines as chat rows (parley_live_rows.py,
docs/LIVE_VOICE.md §Recording, ABSTRACT_AGENT_PROTOCOL §live-rows).

Pinned here:
  * append-only and idempotent on (call, Realtime item id); time-ordered;
  * served by every items read — v1 (parley.db), v2 (state.db source,
    what the live gateway uses with PARLEY_ITEMS_READ_FROM_STATE_DB) and
    v3 — interleaved by time with the chat's turns, carrying
    ``kind: live`` and ``origin: live``;
  * what they must NOT do: start a turn, emit an envelope, write state.db
    (the agent never sees them), count as unread, get linked to a state.db
    row by the reconcile content pass;
  * the route and its capability family;
  * a live call's capture card carries its kind, duration and video flag.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from types import SimpleNamespace

import pytest

from ..parley_db import ParleyDB
from .. import parley_artifacts as art
from .. import parley_chat_migration as migration
from .. import parley_live_rows as live
from .. import parley_route_items as route
from .. import parley_state as state
from .. import parley_turn_linker as linker
from ..parley_unread import compute_unread, invalidate_unread_cache


CHAT = "c0ffee11-live-rows-test"
SESSION = "20261220_000000_live"
SRC = "parley"
BASE = 1_797_000_000.0
CAP = "cap_1797000000000_abcdef"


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


def _add_msg(state_db, role, content, ts):
    conn = sqlite3.connect(str(state_db))
    cur = conn.execute(
        "INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)",
        (SESSION, role, content, ts),
    )
    conn.commit()
    rowid = cur.lastrowid
    conn.close()
    return rowid


def _pin(db, row_id, ts):
    db.exec("UPDATE msg_links SET created_at = ?, updated_at = ? WHERE id = ?", (ts, ts, row_id))


def _rows(*specs):
    """(item_id, role, text, seconds after BASE) → the proxy's row shape."""
    return [{"item_id": i, "role": r, "text": t, "at": int((BASE + s) * 1000), "capture_id": CAP}
            for i, r, t, s in specs]


def _live(items):
    return [(it["role"], it["content"]) for it in items if it.get("kind") == "live"]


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


def _post(ctx, body):
    resp = asyncio.run(live.handle_append(ctx, _Req(body)))
    return resp.status, (json.loads(resp.text) if resp.status == 200 else resp.text)


# ── append ─────────────────────────────────────────────────────────────


def test_append_is_idempotent_on_the_item_and_time_ordered(db):
    out = live.append_rows(db, chat_id=CHAT, rows=_rows(
        ("item_a1", "assistant", "Hi, what can I do?", 3.0),
        ("item_u1", "user", "Hello", 1.0),
    ), now=BASE + 10)
    assert [(o["item_id"], o["created"]) for o in out] == [("item_u1", True), ("item_a1", True)]
    assert out[0]["created_at"] == pytest.approx(BASE + 1.0)
    again = live.append_rows(db, chat_id=CHAT, rows=_rows(
        ("item_u1", "user", "Hello (re-sent, different text)", 1.0),
        ("item_u2", "user", "Book it", 5.0),
        ("", "user", "no id", 6.0),
        ("x", "system", "bad role", 6.0),
        ("y", "user", "   ", 6.0),
    ), now=BASE + 10)
    assert [(o["item_id"], o["created"]) for o in again] == [("item_u1", False), ("item_u2", True)]
    assert again[0]["parley_id"] == out[0]["parley_id"]
    rows = db.fetchall("SELECT role, content, kind, origin, status, agent_row_id FROM msg_links "
                       "WHERE chat_id = ? ORDER BY created_at", (CHAT,))
    assert [tuple(r) for r in rows] == [
        ("user", "Hello", "live", "live", "final", None),
        ("assistant", "Hi, what can I do?", "live", "live", "final", None),
        ("user", "Book it", "live", "live", "final", None),
    ]


def test_the_same_item_id_in_another_call_is_another_row(db):
    a = live.append_rows(db, chat_id=CHAT, rows=[{"item_id": "item_1", "role": "user", "text": "one",
                                                   "at": int(BASE * 1000), "capture_id": "cap_1_aaaaaa"}])
    b = live.append_rows(db, chat_id=CHAT, rows=[{"item_id": "item_1", "role": "user", "text": "two",
                                                   "at": int(BASE * 1000) + 5, "capture_id": "cap_2_bbbbbb"}])
    assert a[0]["parley_id"] != b[0]["parley_id"] and b[0]["created"]


def test_a_future_stamp_is_pulled_back(db):
    out = live.append_rows(db, chat_id=CHAT, rows=_rows(("i", "user", "x", 3600.0)), now=BASE)
    assert out[0]["created_at"] <= BASE + 5.0


# ── every read serves them, by time, marked live ───────────────────────


def test_served_on_every_read_interleaved_by_time_with_origin(db, state_db):
    _add_msg(state_db, "user", "start a call", BASE + 0.5)
    state.record_envelope(db, {"type": "user_message", "chat_id": CHAT, "message_id": "umsg_1", "text": "start a call"})
    _pin(db, "umsg_1", BASE + 0.5)
    live.append_rows(db, chat_id=CHAT, rows=_rows(
        ("item_u1", "user", "What is on tomorrow?", 2.0),
        ("item_a1", "assistant", "Let me ask your agent.", 3.0),
    ), now=BASE + 30)
    _add_msg(state_db, "assistant", "You have two meetings.", BASE + 20.0)
    state.record_envelope(db, {"type": "reply_final", "chat_id": CHAT, "message_id": "msg_1", "text": "You have two meetings."})
    _pin(db, "msg_1", BASE + 20.0)

    expected = [("user", "What is on tomorrow?"), ("assistant", "Let me ask your agent.")]
    v1 = state.list_messages_for_chat(db, CHAT)["items"]
    v2 = state.list_messages_for_chat_with_state_db_source(db, state_db, CHAT, SRC)["items"]
    assert _live(v1) == expected
    assert _live(v2) == expected
    for items in (v1, v2):
        lines = [it for it in items if it.get("kind") == "live"]
        assert all(it.get("origin") == "live" for it in lines)
        contents = [it["content"] for it in items]
        assert contents.index("What is on tomorrow?") > contents.index("start a call")
        assert contents.index("Let me ask your agent.") < contents.index("You have two meetings.")
    assert migration.backfill_chat_sync(db, state_db, CHAT, SRC)["migrated"] is True
    v3 = state.list_messages_for_chat_v3(db, state_db, CHAT)["items"]
    assert _live(v3) == expected
    assert [it["content"] for it in v3] == [
        "start a call", "What is on tomorrow?", "Let me ask your agent.", "You have two meetings.",
    ]
    assert all(it.get("origin") == "live" for it in v3 if it.get("kind") == "live")
    # The user's own message is not marked.
    assert "origin" not in [it for it in v3 if it["content"] == "start a call"][0]


# ── what they must not do ──────────────────────────────────────────────


def test_the_route_emits_nothing_and_never_writes_the_agent_store(db, state_db):
    before = state_db.read_bytes()
    ctx = _ctx(db)
    status, body = _post(ctx, {"chat_id": f"parley:{CHAT}", "rows": _rows(("item_u1", "user", "hi", 1.0))})
    assert status == 200 and body["rows"][0]["created"] is True
    assert db.fetchone("SELECT chat_id FROM msg_links WHERE id = ?", (body["rows"][0]["parley_id"],))["chat_id"] == CHAT
    assert ctx.emitted == []                         # no turn, no envelope, no push
    assert state_db.read_bytes() == before           # the agent never sees them
    assert _post(ctx, {"chat_id": CHAT})[0] == 400
    assert _post(_ctx(db, authed=False), {"chat_id": CHAT, "rows": []})[0] == 401


def test_lines_are_not_unread(db, state_db):
    _add_msg(state_db, "user", "hi", BASE + 1.0)
    state.mark_seen(db, CHAT, now=BASE + 2.0)
    invalidate_unread_cache()
    base = compute_unread(db=db, state_db_path=state_db, source="parley")
    live.append_rows(db, chat_id=CHAT, rows=_rows(("a1", "assistant", "Sure.", 10.0), ("u1", "user", "Thanks", 11.0)),
                     now=BASE + 20)
    invalidate_unread_cache()
    assert compute_unread(db=db, state_db_path=state_db, source="parley") == base


def test_reconcile_never_links_a_line_to_a_state_row_with_the_same_text(db, state_db):
    """The digest the agent receives may quote a line word for word; the
    agent's own copy must stay its own row and the line stay Parley's."""
    out = live.append_rows(db, chat_id=CHAT, rows=_rows(("u1", "user", "Book the dentist", 1.0)), now=BASE + 5)
    twin = _add_msg(state_db, "user", "Book the dentist", BASE + 2.0)
    state.reconcile_from_state_db(db, state_db, CHAT, SRC)
    row = db.fetchone("SELECT agent_row_id, kind FROM msg_links WHERE id = ?", (out[0]["parley_id"],))
    assert row["agent_row_id"] is None and row["kind"] == "live"
    assert db.fetchone("SELECT id FROM msg_links WHERE agent_row_id = ?", (str(twin),))["id"] == f"legacy:{twin}"


def test_route_is_registered_under_its_own_family():
    from .. import parley_capabilities as caps

    class _Router:
        def __init__(self):
            self.paths = []

        def add_post(self, path, handler):
            self.paths.append(path)

    app = SimpleNamespace(router=_Router())
    live.register_live_rows_routes(app, SimpleNamespace())
    assert app.router.paths == ["/v1/live-rows"]
    assert caps.families_for_paths(app.router.paths) == ["live-rows"]


# ── the call's card ────────────────────────────────────────────────────


def test_a_live_call_card_says_call_duration_and_video(db):
    r = art.sync_capture(db, capture_id=CAP, chat_id=CHAT, present=True, title="Live call 2026-12-20",
                         live=True, doc_id="cafe0002", path=f"/c/{CAP}/transcript.md", started_at=BASE,
                         meta={"capture_kind": "live-call", "duration_ms": 0, "video": False}, now=BASE + 1)
    assert r["cause"] == "created"
    r2 = art.sync_capture(db, capture_id=CAP, chat_id=CHAT, present=True, live=False,
                          meta={"capture_kind": "live-call", "duration_ms": 95_000, "video": True}, now=BASE + 99)
    assert r2["cause"] == "updated"
    items = [{"parley_id": r["artifact_id"], "kind": "artifact", "role": "notification"}]
    art.attach_artifacts(db, items, chat_id=CHAT)
    a = items[0]["artifact"]
    assert (a["capture_kind"], a["duration_ms"], a["video"], a["live"]) == ("live-call", 95_000, True, False)
    # A meeting's card has none of it, and junk meta is ignored.
    m = art.sync_capture(db, capture_id="cap_m", chat_id=CHAT, present=True, title="Standup", live=True,
                         doc_id="cafe0003", started_at=BASE, meta={"capture_kind": "nope", "video": "yes"}, now=BASE + 2)
    items = [{"parley_id": m["artifact_id"], "kind": "artifact", "role": "notification"}]
    art.attach_artifacts(db, items, chat_id=CHAT)
    assert "capture_kind" not in items[0]["artifact"] and "video" not in items[0]["artifact"]


def test_scoped_verification_completion(db):
    meta = dict(version=1, kind="check", user_message_id="umsg_check", live_call="peer",
                generation=1, reply_id="r", utterance_id="u", call_id="check:r")
    row = live.append_rows(db, chat_id=CHAT, rows=[dict(item_id="r", text="Paris", at=BASE*1000,
                                                       role="assistant", live_ask=dict(meta, kind="line"))])[0]
    state.record_envelope(db, dict(type="user_message", chat_id=CHAT, message_id="umsg_check",
                                   origin="live_ask", live_ask=meta, text="independent question"))
    reply = dict(type="reply_final", chat_id=CHAT, message_id="answer", text="Paris")
    state.record_envelope(db, reply, user_message_id="umsg_check")
    assert reply["should_push"] is False
    update = dict(meta, verdict={"kind": "confirmed"}, answer="Paris")
    live.append_rows(db, chat_id=CHAT, rows=[dict(completion=update)]*2)
    items = [dict(parley_id=mid) for mid in ("umsg_check", "answer", row["parley_id"])]
    state.attach_origins(db, items, chat_id=CHAT)
    assert [i["live_ask"] for i in items] == [update, update, dict(meta, kind="line")]


def test_roles_and_interruption(db):
    rows = [dict(role=role, item_id="same", text="hello", at=BASE * 1000, interrupted=True)
            for role in ("user", "assistant")]
    result = live.append_rows(db, chat_id=CHAT, rows=rows)
    assert len({r["parley_id"] for r in result}) == 2
    stored = db.fetchall("SELECT live_ask FROM msg_links WHERE chat_id = ?", (CHAT,))
    assert all(json.loads(r["live_ask"])["interrupted"] for r in stored)
    items = [dict(parley_id=r["parley_id"], kind="live") for r in result]
    state.attach_origins(db, items, chat_id=CHAT)
    assert all(it["interrupted"] for it in items)
    assert all(not r["created"] for r in live.append_rows(db, chat_id=CHAT, rows=rows))


def test_a_completion_that_arrives_before_its_hand_over_row_is_applied_when_the_row_lands(db):
    """A call hung up right after asking: the bridge's "not spoken" completion
    can reach the plugin before the hand-over turn's own row exists."""
    meta = dict(version=1, kind="delegate", user_message_id="umsg_early", live_call="peer", generation=1,
                call_id="c", request="Tomorrow?")
    update = dict(meta, spoken="no")
    live.append_rows(db, chat_id=CHAT, rows=[dict(completion=update)])
    state.record_envelope(db, dict(type="user_message", chat_id=CHAT, message_id="umsg_early",
                                   origin="live_ask", live_ask=meta, text="[Request from the live call]\nTomorrow?"))
    reply = dict(type="reply_final", chat_id=CHAT, message_id="answer_early", text="Dentist at nine.")
    state.record_envelope(db, reply, user_message_id="umsg_early")
    items = [dict(parley_id=mid) for mid in ("umsg_early", "answer_early")]
    state.attach_origins(db, items, chat_id=CHAT)
    assert [i["live_ask"] for i in items] == [update, update]
    # Applied once, then forgotten.
    assert live.take_early(CHAT, "umsg_early") is None
