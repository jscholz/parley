"""DELETE /v1/conversations/{id} refuses an id with no source prefix.

A bare id used to default to source=parley, so a client-side look-alike
row (short id) hard-deleted the real `parley:<id>` chat (2026-05-03 data
loss; 2026-12-18 stray-row near miss). The refusal must happen before
anything is interrupted, tombstoned or deleted.

Failing-first: without the guard the bare id reaches
delete_conversation_sync and the handler answers 200."""

import asyncio
from types import SimpleNamespace

import pytest

CHAT = "9f1c2d3e-aaaa-bbbb-cccc-0123456789ab"


@pytest.fixture
def routes():
    from backends.hermes.plugin import parley_route_conversations as r  # noqa: WPS433
    return r


def _adapter():
    return SimpleNamespace(
        _check_http_auth=lambda request: True,
        _active_sessions={},
        _session_state_cache={},
        _sid_to_chat_id_cache={},
    )


def _delete(routes, monkeypatch, raw_id):
    calls = []
    monkeypatch.setattr(
        routes, "delete_conversation_sync",
        lambda adapter, chat_id, source="parley": calls.append((chat_id, source)) or "not_found",
    )
    adapter = _adapter()
    request = SimpleNamespace(match_info={"id": raw_id})
    response = asyncio.run(routes.handle_delete(adapter, request))
    return response, calls, adapter


def test_bare_id_is_refused_and_nothing_is_touched(routes, monkeypatch):
    response, calls, adapter = _delete(routes, monkeypatch, CHAT)
    assert response.status == 400
    assert calls == []
    assert not routes.is_chat_deleted(adapter, CHAT)


def test_unknown_prefix_is_refused(routes, monkeypatch):
    response, calls, _ = _delete(routes, monkeypatch, f"nosuchplatform:{CHAT}")
    assert response.status == 400
    assert calls == []


def test_prefixed_id_still_reaches_the_delete(routes, monkeypatch):
    response, calls, _ = _delete(routes, monkeypatch, f"parley:{CHAT}")
    assert response.status == 404          # the stubbed delete says not_found
    assert calls == [(CHAT, "parley")]
