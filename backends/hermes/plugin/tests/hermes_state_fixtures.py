"""state.db fixtures in the two shapes Parley's readers must understand.

* ``legacy`` — the minimal messages/sessions subset older hermes builds and
  most of this suite's fixtures use: NO ``display_kind`` /
  ``display_metadata`` columns. The readers must tolerate their absence.
* ``hermes_1_0_7`` — hermes' own DDL, copied verbatim from hermes 1.0.7
  ``persistence/sqlite/_schema_ddl.py`` (``system_prompts`` / ``sessions`` /
  ``messages``, the file's lines 186-294; SCHEMA_VERSION 35). hermes 0.23.4's
  ``messages`` table is column-for-column the same (its
  ``persistence/sqlite/_schema_ddl.py`` lines 197-228, SCHEMA_VERSION 33);
  only ``sessions.project_id`` is new in 1.0.7. Indexes, triggers and the
  FTS tables are left out: no reader depends on them, and search tests add
  their own FTS table.

``snapshot_normal_conversation`` is the golden-comparison probe: what every
reader serves for an ordinary conversation, captured before and after a
change on the same fixture (``golden/normal_conversation.json``).
"""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any, Dict, Optional

CHAT = "c0a01ab1-5157-4e11-8e1e-0000000000a7"
SESSION = "20270101_000000_fixture"
BASE_TS = 1_800_000_000.0

LEGACY_DDL = """
CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    user_id TEXT,
    started_at REAL NOT NULL,
    parent_session_id TEXT,
    system_prompt TEXT
);
CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT,
    timestamp REAL NOT NULL,
    tool_name TEXT,
    tool_call_id TEXT,
    tool_calls TEXT
);
"""

# Verbatim from hermes 1.0.7 persistence/sqlite/_schema_ddl.py (lines 186-294).
HERMES_1_0_7_DDL = """
CREATE TABLE IF NOT EXISTS system_prompts (
    hash TEXT PRIMARY KEY,
    prompt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    runtime_revision INTEGER NOT NULL DEFAULT 0,
    runtime_generation INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    created_source TEXT,
    user_id TEXT,
    session_key TEXT,
    chat_id TEXT,
    chat_type TEXT,
    thread_id TEXT,
    display_name TEXT,
    origin_json TEXT,
    expiry_finalized INTEGER DEFAULT 0,
    model TEXT,
    model_config TEXT,
    system_prompt TEXT,
    system_prompt_hash TEXT,
    parent_session_id TEXT,
    started_at REAL NOT NULL,
    ended_at REAL,
    end_reason TEXT,
    message_count INTEGER DEFAULT 0,
    tool_call_count INTEGER DEFAULT 0,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cache_read_tokens INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    reasoning_tokens INTEGER DEFAULT 0,
    cwd TEXT,
    git_branch TEXT,
    git_repo_root TEXT,
    git_metadata_generation INTEGER NOT NULL DEFAULT 0,
    billing_provider TEXT,
    billing_base_url TEXT,
    billing_mode TEXT,
    estimated_cost_usd REAL,
    actual_cost_usd REAL,
    cost_status TEXT,
    cost_source TEXT,
    pricing_version TEXT,
    title TEXT,
    title_source TEXT,
    last_activity_at REAL,
    last_activity_description TEXT,
    last_activity_provenance TEXT,
    api_call_count INTEGER DEFAULT 0,
    handoff_state TEXT,
    handoff_platform TEXT,
    handoff_error TEXT,
    compression_failure_cooldown_until REAL,
    compression_failure_error TEXT,
    compression_fallback_streak INTEGER NOT NULL DEFAULT 0,
    compression_ineffective_count INTEGER NOT NULL DEFAULT 0,
    compression_recovery_deadline REAL,
    compression_overload_streak INTEGER NOT NULL DEFAULT 0,
    profile_name TEXT,
    transport_profile TEXT,
    rewind_count INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    auto_archived INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    last_read_at REAL,
    tool_names TEXT,
    transcript_revision INTEGER NOT NULL DEFAULT 0,
    prompt_cache_clock TEXT,
    project_id TEXT,
    FOREIGN KEY (parent_session_id) REFERENCES sessions(id),
    FOREIGN KEY (system_prompt_hash) REFERENCES system_prompts(hash)
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    role TEXT NOT NULL,
    content TEXT,
    tool_call_id TEXT,
    tool_calls TEXT,
    tool_name TEXT,
    effect_disposition TEXT,
    timestamp REAL NOT NULL,
    token_count INTEGER,
    finish_reason TEXT,
    reasoning TEXT,
    reasoning_content TEXT,
    reasoning_details TEXT,
    codex_reasoning_items TEXT,
    codex_message_items TEXT,
    platform_message_id TEXT,
    observed INTEGER DEFAULT 0,
    _compressed_summary INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    compacted INTEGER NOT NULL DEFAULT 0,
    api_content TEXT,
    display_kind TEXT,
    display_metadata TEXT,
    display_identity BLOB,
    display_order INTEGER,
    message_uid TEXT,
    absorbed_message_uids TEXT,
    tool_call_uids TEXT,
    tool_call_uid TEXT
);
"""

SHAPES = ("legacy", "hermes_1_0_7")


def make_state_db(path: Path, shape: str, *, chat_id: str = CHAT) -> Path:
    """An empty state.db of ``shape`` holding one parley session for ``chat_id``."""
    ddl = {"legacy": LEGACY_DDL, "hermes_1_0_7": HERMES_1_0_7_DDL}[shape]
    with sqlite3.connect(path) as conn:
        conn.executescript(ddl)
        conn.execute("INSERT INTO sessions (id, source, user_id, started_at) VALUES (?, 'parley', ?, ?)",
                     (SESSION, chat_id, BASE_TS))
    return path


def has_display(path: Path) -> bool:
    with sqlite3.connect(path) as conn:
        return "display_kind" in {r[1] for r in conn.execute("PRAGMA table_info(messages)")}


def add_row(path: Path, role: str, content: Optional[str], ts: float, *,
            display_kind: Optional[str] = None, display_metadata: Optional[Dict[str, Any]] = None,
            tool_name: Optional[str] = None, tool_call_id: Optional[str] = None,
            tool_calls: Optional[str] = None) -> int:
    """Insert one messages row; display columns only on a shape that has them."""
    cols = ["session_id", "role", "content", "timestamp", "tool_name", "tool_call_id", "tool_calls"]
    vals: list = [SESSION, role, content, ts, tool_name, tool_call_id, tool_calls]
    if display_kind is not None or display_metadata is not None:
        assert has_display(path), "display columns need the hermes_1_0_7 shape"
        cols += ["display_kind", "display_metadata"]
        vals += [display_kind, json.dumps(display_metadata) if display_metadata is not None else None]
    with sqlite3.connect(path) as conn:
        cur = conn.execute(f"INSERT INTO messages ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
                           vals)
        return int(cur.lastrowid)


TOOL_CALLS = json.dumps([{"id": "call_1", "type": "function",
                          "function": {"name": "terminal", "arguments": "{\"command\": \"date\"}"}}])


def seed_normal_conversation(state_mod, parley_db, path: Path, *, chat_id: str = CHAT) -> Dict[str, int]:
    """An ordinary two-turn conversation with a tool call, every row linked
    the way write-through + the linker leave it, plus one envelope-only
    reply still waiting for its flush. Returns the state ids."""
    t = BASE_TS
    ids = {
        "u1": add_row(path, "user", "hello there", t + 1),
        "orch": add_row(path, "assistant", "", t + 2, tool_calls=TOOL_CALLS),
        "tool": add_row(path, "tool", "Thu Jan 14 08:00:00 UTC 2027", t + 3, tool_name="terminal",
                        tool_call_id="call_1"),
        "a1": add_row(path, "assistant", "It is Thursday morning.", t + 4),
        "u2": add_row(path, "user", "and the weather?", t + 5),
        "a2": add_row(path, "assistant", "Grey, 6 °C, light rain later.", t + 6),
    }
    link = state_mod.upsert_msg_link
    link(parley_db, id="umsg_1", chat_id=chat_id, role="user", content="hello there",
         agent_row_id=str(ids["u1"]), created_at=t + 1)
    link(parley_db, id=f"legacy:{ids['orch']}", chat_id=chat_id, role="assistant", content="",
         agent_row_id=str(ids["orch"]), tool_calls=TOOL_CALLS, created_at=t + 2)
    link(parley_db, id="tr:call_1", chat_id=chat_id, role="tool", content="Thu Jan 14 08:00:00 UTC 2027",
         agent_row_id=str(ids["tool"]), tool_name="terminal", tool_call_id="call_1", created_at=t + 3)
    link(parley_db, id="msg_1", chat_id=chat_id, role="assistant", content="It is Thursday morning.",
         agent_row_id=str(ids["a1"]), created_at=t + 4)
    link(parley_db, id="umsg_2", chat_id=chat_id, role="user", content="and the weather?",
         agent_row_id=str(ids["u2"]), created_at=t + 5)
    link(parley_db, id="msg_2", chat_id=chat_id, role="assistant", content="Grey, 6 °C, light rain later.",
         agent_row_id=str(ids["a2"]), created_at=t + 6)
    # Envelope-only: streamed and final, not flushed to state.db yet.
    link(parley_db, id="umsg_3", chat_id=chat_id, role="user", content="thanks!", created_at=t + 7)
    link(parley_db, id="msg_3", chat_id=chat_id, role="assistant", content="Any time.", created_at=t + 8)
    return ids


def snapshot_normal_conversation(state_mod, unread_mod, db_cls, tmp: Path) -> Dict[str, Any]:
    """Every reader's output for the normal conversation, in both shapes."""
    out: Dict[str, Any] = {}
    for shape in SHAPES:
        d = tmp / shape
        d.mkdir(parents=True, exist_ok=True)
        path = make_state_db(d / "state.db", shape)
        db = db_cls(d / "parley.db")
        try:
            ids = seed_normal_conversation(state_mod, db, path)
            out[shape] = {
                "v2_tail": state_mod.list_messages_for_chat_with_state_db_source(db, path, CHAT, "parley"),
                "v2_before": state_mod.list_messages_for_chat_with_state_db_source(
                    db, path, CHAT, "parley", limit=2, before_id=ids["a2"]),
                "v2_after": state_mod.list_messages_after_for_chat_with_state_db_source(
                    db, path, CHAT, "parley", after_id=ids["orch"]),
                "v2_around": state_mod.list_messages_around_for_chat_with_state_db_source(
                    db, path, CHAT, "parley", target="msg_1", context_before=2, context_after=2),
                "v3_tail": state_mod.list_messages_for_chat_v3(db, path, CHAT),
                "v3_around": state_mod.list_messages_around_for_chat_v3(
                    db, path, CHAT, target="msg_1", context_before=2, context_after=2),
                "unread": unread_mod._compute_unread_uncached(db=db, state_db_path=path, source="parley"),
            }
        finally:
            db.close()
    # Key order kept: the wire shape is compared field order and all.
    return json.loads(json.dumps(out, default=str))
