"""A user-role turn that Parley itself sent (the meeting hand-off) carries
origin "parley", stored with the turn and returned with it, so clients show it
as Parley's instruction rather than the user's words (2026-12-15)."""
from __future__ import annotations

from ..parley_db import ParleyDB
from .. import parley_state as state

HANDOFF = ('📼 Recording "Meeting 2026-12-15" finished (3:24, 5 segments). Transcript: /x/transcript.md\n\n'
           'Ingest it now following the meeting-transcript-ingest skill if available; otherwise read it.')


def test_origin_is_stored_and_returned(tmp_path):
    db = ParleyDB(tmp_path / "parley.db")
    state.record_envelope(db, {"type": "user_message", "chat_id": "c1", "message_id": "umsg_1_a", "text": HANDOFF, "origin": "parley"})
    state.record_envelope(db, {"type": "user_message", "chat_id": "c1", "message_id": "umsg_2_b", "text": "my own words"})
    items = [{"role": "user", "parley_id": "umsg_1_a"}, {"role": "user", "parley_id": "umsg_2_b"}, {"role": "assistant", "parley_id": "msg_3"}]
    state.attach_origins(db, items, chat_id="c1")
    assert items[0].get("origin") == "parley"
    assert "origin" not in items[1] and "origin" not in items[2]
    db.close()


def test_past_meeting_handoffs_are_marked_on_open(tmp_path):
    path = tmp_path / "parley.db"
    db = ParleyDB(path)
    state.upsert_msg_link(db, id="umsg_old", chat_id="c1", role="user", content=HANDOFF, status="final")
    state.upsert_msg_link(db, id="umsg_mine", chat_id="c1", role="user", content='📼 Recording "x" is what I said', status="final")
    db.close()
    db = ParleyDB(path)   # the migration runs when the store opens
    rows = {r["id"]: r["origin"] for r in db.fetchall("SELECT id, origin FROM msg_links")}
    assert rows["umsg_old"] == "parley"
    assert rows["umsg_mine"] is None, "only the pipeline's fixed text is marked"
    db.close()


def test_hermes_timeline_events_carry_their_display_text(tmp_path):
    """hermes writes some user-role rows itself as timeline events (display_kind
    async_delegation_complete, process_complete, …) with a display_text. They are
    returned as origin "hermes" with that text, so clients show the event line
    rather than the user's bubble (2026-12-15)."""
    import json, sqlite3, time
    from .test_user_message_broadcast import _make_current_schema_state_db
    st = state
    chat_id = "events"
    path = _make_current_schema_state_db(tmp_path / "state.db", chat_id=chat_id)
    with sqlite3.connect(path) as conn:
        conn.execute("ALTER TABLE messages ADD COLUMN display_kind TEXT")
        conn.execute("ALTER TABLE messages ADD COLUMN display_metadata TEXT")
        sid = conn.execute("SELECT id FROM sessions LIMIT 1").fetchone()[0]
        now = time.time()
        conn.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, 'user', 'hello', ?)", (sid, now))
        conn.execute("INSERT INTO messages (session_id, role, content, timestamp, display_kind, display_metadata) VALUES (?, 'user', ?, ?, ?, ?)",
                     (sid, "[ASYNC DELEGATION BATCH COMPLETE — deleg_1]\nA background fan-out finished.", now + 1,
                      "async_delegation_complete", json.dumps({"display_text": "3 background tasks finished"})))
        conn.execute("INSERT INTO messages (session_id, role, content, timestamp, display_kind) VALUES (?, 'user', ?, ?, 'internal_notification')",
                     (sid, "[ASYNC DELEGATION BATCH COMPLETE — deleg_2]\nOn a messaging platform.", now + 2))
    pdb = ParleyDB(tmp_path / "parley.db")
    items = st.list_messages_for_chat_with_state_db_source(pdb, path, chat_id, "parley")["items"]
    assert "origin" not in [i for i in items if i["content"] == "hello"][0]
    ev = [i for i in items if "deleg_1" in i["content"]][0]
    assert ev["origin"] == "hermes" and ev["display_kind"] == "async_delegation_complete"
    assert ev["display_text"] == "3 background tasks finished"
    msg = [i for i in items if "messaging platform" in i["content"]][0]
    assert msg["origin"] == "hermes" and msg["display_text"] == "Background task finished"
    pdb.close()
