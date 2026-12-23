"""Exercise the gateway's actual schema and write guards in a temporary profile."""
import asyncio
from contextlib import closing
import json
import sqlite3
import sys
from types import SimpleNamespace

import pytest

from .. import parley_route_conversations as routes


@pytest.fixture
def gateway(tmp_path, monkeypatch):
    pytest.importorskip("persistence_assembly")
    from persistence_assembly import open_persistence, profile_scope
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from persistence.conversation.sessions import NewSession, SessionLineageKind
    from persistence.conversation.messages import NewMessage

    monkeypatch.setattr(routes, "_purge_hindsight_for_session_uuids", lambda ids: None)
    # The suite replaces the platform base with a minimal stub.
    monkeypatch.setattr(sys.modules["gateway.platforms.base"], "get_document_cache_dir",
                        lambda: tmp_path / "cache" / "documents", raising=False)
    token = set_hermes_home_override(tmp_path)
    try:
        with open_persistence(profile_scope(home=tmp_path), eager=True) as store:
            store.sessions.create(NewSession("root", "parley", user_id="chat"))
            store.messages.append("root", NewMessage(role="user", content="hello"))
            store.sessions.end("root", "compression")
            store.sessions.create(NewSession("tip", "parley", parent_session_id="root"))
            store.messages.append("tip", NewMessage(role="assistant", content="hello"))
            store.sessions.create(NewSession(
                "delegate", "subagent", parent_session_id="tip",
                lineage_kind=SessionLineageKind.DELEGATE,
            ))
            store.sessions.create(NewSession("other", "whatsapp", user_id="chat"))
            authority = SimpleNamespace(persistence=store)
            yield store, SimpleNamespace(
                gateway_runner=SimpleNamespace(session_authority=authority),
                _state_db_path=tmp_path / "state.db", _check_http_auth=lambda req: True,
            )
    finally:
        reset_hermes_home_override(token)


def test_delete_runtime_history(gateway, monkeypatch):
    from persistence.workers.executions import WorkerKind
    store, adapter = gateway
    epoch = store.runtime.begin_epoch(instance_id="test")
    admission, _ = store.admissions.admit(
        epoch=epoch, principal_id="test", session_id="tip", request_id="request", payload={},
    )
    assert routes.delete_conversation_sync(adapter, "chat") == "active"
    store.admissions.cancel(epoch=epoch, admission_id=admission.admission_id)
    worker = dict(epoch=epoch, execution_id="worker", session_id="tip", generation=0)
    store.worker_executions.register(**worker, kind=WorkerKind.COMPUTE, adoption_secret="secret")
    store.worker_executions.finish(**worker, sequence=1)
    monkeypatch.setattr("persistence_assembly.open_persistence", lambda *a: pytest.fail("second handle"))
    snapshot = adapter._state_db_path.parent / "sessions" / "session_tip.json"
    snapshot.parent.mkdir(exist_ok=True)
    snapshot.write_text("{}")
    with closing(sqlite3.connect(adapter._state_db_path)) as db:
        assert db.execute("""SELECT 1 FROM sqlite_master WHERE type='trigger'
            AND name='sessions_runtime_ledger_delete_guard'""").fetchone()
        for table in ("messages", "session_admissions", "worker_executions"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
        assert routes.delete_conversation_sync(adapter, "missing") == "not_found"
        assert routes.delete_conversation_sync(adapter, "chat") == "ok"
        assert db.execute("SELECT id FROM sessions").fetchall() == [("other",)]
        for table in ("messages", "session_admissions", "worker_executions"):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()
    assert not snapshot.exists()
    assert store.sessions.get("other")  # borrowed handle remains open


def test_guarded_child_refuses_delete(gateway):
    store, adapter = gateway
    adapter.gateway_runner = None  # exercise shared factory
    assert store.coordination.try_acquire_turn_lease(session_id="tip", holder="test")
    request = SimpleNamespace(match_info={"id": "parley:chat"})
    response = asyncio.run(routes.handle_delete(adapter, request))
    assert response.status == 409
    assert "still working" in json.loads(response.text)["error"]
    assert not routes.is_chat_deleted(adapter, "chat")
    assert store.sessions.get("root") and store.sessions.get("tip")
    store.coordination.release_turn_lease(session_id="tip", holder="test")
    assert routes.delete_conversation_sync(adapter, "chat") == "ok"


def test_missing_factory_never_bypasses_ledger(gateway, monkeypatch):
    store, adapter = gateway
    monkeypatch.setitem(sys.modules, "persistence_assembly", None)
    assert routes.delete_conversation_sync(adapter, "chat") == "error"
    assert store.sessions.get("root") and store.sessions.get("tip")


def test_local_turn_blocks_all_rotations_before_lease(gateway):
    from persistence.conversation.sessions import NewSession
    store, adapter = gateway
    store.sessions.create(NewSession("rotation", "parley", user_id="chat"))
    adapter._active_sessions = {routes.SESSION_KEY_PREFIX + "chat": asyncio.Event()}
    request = SimpleNamespace(match_info={"id": "parley:chat"})
    response = asyncio.run(routes.handle_delete(adapter, request))
    assert response.status == 409
    assert not routes.is_chat_deleted(adapter, "chat")
    assert store.sessions.get("root") and store.sessions.get("rotation")
    adapter._active_sessions.clear()
    assert routes.delete_conversation_sync(adapter, "chat") == "ok"
    assert store.sessions.get("root") is None
    assert store.sessions.get("rotation") is None
