"""A turn the bridge posts for the user is a SPOKEN turn, and says so.

Call-mode turns go out as POST <proxy>/api/parley/messages. The proxy
(proxy/parley/messages.ts) accepts an optional `voice: true` and passes
it on to the agent; the bridge never set it, so the agent could not tell
a spoken turn from a typed one.

aiohttp is replaced with a recording fake — nothing leaves the process.
"""

import os
import sys
import types

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import stt_bridge


class _FakeContent:
    def __aiter__(self):
        return self

    async def __anext__(self):
        raise StopAsyncIteration


class _FakeResponse:
    status = 200
    content = _FakeContent()

    async def text(self):
        return ""

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return False


def _fake_aiohttp(posts):
    class _Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

        def post(self, url, json=None, headers=None):
            posts.append((url, json))
            return _FakeResponse()

    mod = types.ModuleType("aiohttp")
    mod.ClientSession = _Session
    return mod


class _FakePeer:
    def __init__(self, **extra):
        self.peer_id = "voice-flag-test-01"
        self.on_transcript = None
        self.data_channel = None
        self.extra = {"proxy_url": "http://proxy.invalid", **extra}


@pytest.mark.asyncio
async def test_chat_route_marks_the_turn_as_voice(monkeypatch):
    posts = []
    monkeypatch.setitem(sys.modules, "aiohttp", _fake_aiohttp(posts))
    peer = _FakePeer(chat_id="parley:abc")

    await stt_bridge._dispatch_to_agent(peer, "what's the weather")

    assert posts == [(
        "http://proxy.invalid/api/parley/messages",
        {"chat_id": "parley:abc", "text": "what's the weather", "voice": True},
    )]


@pytest.mark.asyncio
async def test_chat_route_keeps_the_user_message_id(monkeypatch):
    posts = []
    monkeypatch.setitem(sys.modules, "aiohttp", _fake_aiohttp(posts))
    peer = _FakePeer(chat_id="parley:abc")

    await stt_bridge._dispatch_to_agent(peer, "hello", user_message_id="umsg_1")

    (_url, body), = posts
    assert body == {
        "chat_id": "parley:abc", "text": "hello",
        "voice": True, "user_message_id": "umsg_1",
    }


@pytest.mark.asyncio
async def test_legacy_responses_route_body_is_unchanged(monkeypatch):
    """`voice` is a /api/parley/messages field; the OpenAI-shaped
    /responses body must not grow an unknown top-level key."""
    posts = []
    monkeypatch.setitem(sys.modules, "aiohttp", _fake_aiohttp(posts))
    peer = _FakePeer(chat_id=None, backend="hermes", conv_name="parley-x")

    await stt_bridge._dispatch_to_agent(peer, "hello")

    assert posts == [(
        "http://proxy.invalid/api/hermes/responses",
        {"input": "hello", "stream": True, "conversation": "parley-x"},
    )]
