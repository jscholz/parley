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
