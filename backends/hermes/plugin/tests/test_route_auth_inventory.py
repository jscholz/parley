"""Every HTTP route the plugin serves requires the bearer token.

2026-12-31: a test of the box's backup tool posted to POST /v1/push/system
with no token and the owner's phone got two "Backups are failing" alerts.
The push / unread / pins / activity routes were "loopback-only +
unauthenticated" by design; loopback is not a credential. Same class as the
2026-10-29 settings clobber (test_user_settings.py).

Two layers here:

* an inventory test that mounts the adapter's REAL route table
  (``ParleyAdapter._mount_http_routes``) on a bare Application and sends
  every route a request without a token, with a wrong one, and with a
  malformed header — each must answer 401 before touching any state (the
  ctx's store, dispatcher and envelope fan-out are tripwires). A future
  route added without the gate fails here; the deliberately open ones are
  an explicit allow-list;
* per-route tests for the routes this change protects: no token / wrong
  token = 401 and nothing happens; the right token = works as before.

No sockets: handlers are called in-process with fake requests.
"""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from .. import ParleyAdapter
from .. import parley_routes as routes
from .. import parley_state as state
from ..parley_db import ParleyDB

TOKEN = "test-token-not-a-secret"

# Deliberately reachable without a token. GET /health is the liveness probe:
# plugin/tool status only, no user data, changes nothing.
OPEN_ROUTES = {("GET", "/health")}


class _Tripwire:
    """Any use — attribute, call — is recorded and fails the request."""

    def __init__(self, name, touched):
        object.__setattr__(self, "_name", name)
        object.__setattr__(self, "_touched", touched)

    def __getattr__(self, attr):
        self._touched.append(f"{self._name}.{attr}")
        raise AssertionError(f"route touched {self._name}.{attr} before auth")

    def __call__(self, *a, **kw):
        self._touched.append(f"{self._name}()")
        raise AssertionError(f"route called {self._name} before auth")


class _Router:
    """Records add_<method>(path, handler) in registration order — the
    suite's aiohttp is a stub (root conftest.py), and the inventory only
    needs the table and the handlers. Resolution = first registration of
    (method, path), as aiohttp does."""

    def __init__(self):
        self.table = []

    def _add(self, method):
        def add(path, handler, **_kw):
            self.table.append((method, path, handler))
        return add

    def __getattr__(self, name):
        if name.startswith("add_"):
            return self._add(name[4:].upper())
        raise AttributeError(name)

    def resources(self):
        return [SimpleNamespace(canonical=p) for _, p, _ in self.table]

    def first(self, method, path):
        return next(h for m, p, h in self.table if (m, p) == (method, path))


class _App:
    def __init__(self):
        self.router = _Router()


class _AnyKey(dict):
    def __missing__(self, key):
        return "x"

    def get(self, key, default=None):
        return "x"


def _bad_request(method, headers, touched):
    """A request whose body and stream are tripwires: a handler that reads
    them before checking the token fails the inventory."""
    wire = _Tripwire("request-body", touched)

    async def json():
        return wire()

    return SimpleNamespace(
        method=method, headers=headers, match_info=_AnyKey(), query={}, rel_url=SimpleNamespace(query={}),
        json=json, read=json, text=json, post=json, content=wire, can_read_body=True, body_exists=True,
        get=lambda k, d=None: d, app=None, remote="127.0.0.1",
    )


def _adapter():
    a = ParleyAdapter.__new__(ParleyAdapter)
    a._token = TOKEN
    a._host = "127.0.0.1"
    a._port = 1
    return a


def _mounted_app(monkeypatch):
    monkeypatch.setenv("PARLEY_LLM_RELAY", "1")  # mount the relay routes too
    touched: list = []
    adapter = _adapter()
    ctx = SimpleNamespace(
        db=_Tripwire("db", touched),
        dispatcher=_Tripwire("dispatcher", touched),
        state_db_path=_Tripwire("state_db_path", touched),
        emit_envelope=_Tripwire("emit_envelope", touched),
        send_envelope=_Tripwire("send_envelope", touched),
        vapid_subject="mailto:test@example.com",
        check_http_auth=adapter._check_http_auth,
        platform_url=adapter._self_url(),
    )
    app = _App()
    adapter._mount_http_routes(app, ctx)
    return app, touched


BAD_HEADERS = [
    {},
    {"Authorization": "Bearer wrong"},
    {"Authorization": "Bearer "},
    {"Authorization": f"Basic {TOKEN}"},
    {"Authorization": TOKEN},
]


def test_every_route_but_the_allow_list_refuses_a_request_without_the_token(monkeypatch):
    app, touched = _mounted_app(monkeypatch)
    table = app.router.table
    assert len(table) > 60, "route table did not mount"
    keys = {(m, p) for m, p, _ in table}
    assert OPEN_ROUTES <= keys, "allow-list names a route that no longer exists"
    failures, seen = [], set()
    for method, path, handler in table:
        if (method, path) in seen:
            continue  # a later duplicate is never served (first match wins)
        seen.add((method, path))
        if (method, path) in OPEN_ROUTES:
            continue
        for headers in BAD_HEADERS:
            try:
                status = asyncio.run(handler(_bad_request(method, headers, touched))).status
            except AssertionError as e:
                status = f"side effect: {e}"
            except Exception as e:  # a handler that does work before auth
                status = f"{type(e).__name__}: {e}"
            if status != 401:
                failures.append((method, path, headers, status))
    assert not failures, "routes reachable without the bearer token:\n" + "\n".join(map(str, failures))
    assert not touched, touched


def test_the_push_and_unread_families_are_in_the_inventory(monkeypatch):
    """Guards the inventory itself: the routes of the 2026-12-31 incident are mounted."""
    app, _ = _mounted_app(monkeypatch)
    keys = {(m, p) for m, p, _ in app.router.table}
    for must in [("POST", "/v1/push/system"), ("POST", "/v1/push/test"), ("POST", "/v1/push/subscribe"),
                 ("POST", "/v1/push/subscribe-native"), ("POST", "/v1/unread/seen"),
                 ("POST", "/v1/unread/mark"), ("POST", "/v1/push/visibility"), ("DELETE", "/v1/activity/{item_id}"),
                 ("GET", "/v1/usage"), ("GET", "/v1/skills"), ("POST", "/v1/llm/chat/completions"),
                 ("POST", "/v1/responses"), ("GET", "/v1/events")]:
        assert must in keys, must


def test_v1_health_is_the_gated_health_list_not_the_open_probe(monkeypatch):
    """GET /v1/health is registered twice; the first (the Health section's
    token-gated list) is the one served. The open probe is GET /health."""
    app, _ = _mounted_app(monkeypatch)
    handler = app.router.first("GET", "/v1/health")
    assert asyncio.run(handler(_bad_request("GET", {}, []))).status == 401


# ── the adapter's checker ─────────────────────────────────────────────────

class _H:
    def __init__(self, headers): self.headers = headers


def test_check_http_auth_is_exact_and_refuses_an_empty_token():
    a = _adapter()
    assert a._check_http_auth(_H({"Authorization": f"Bearer {TOKEN}"}))
    assert a._check_http_auth(_H({"Authorization": f"Bearer  {TOKEN} "}))
    assert not a._check_http_auth(_H({"Authorization": f"Bearer {TOKEN}x"}))
    assert not a._check_http_auth(_H({}))
    a._token = ""
    assert not a._check_http_auth(_H({"Authorization": "Bearer "}))
    assert not a._check_http_auth(_H({"Authorization": "Bearer x"}))


def test_self_url_names_a_reachable_loopback_address():
    a = _adapter()
    a._host, a._port = "0.0.0.0", 8745
    assert a._self_url() == "http://127.0.0.1:8745"
    a._host = "::1"
    assert a._self_url() == "http://[::1]:8745"
    a._host = "192.0.2.5"
    assert a._self_url() == "http://192.0.2.5:8745"


# ── per-route: no token / wrong token = nothing happens; right token = works ─

class _Req:
    def __init__(self, method, body, headers, match_info=None):
        self.method = method
        self._body = body
        self.headers = headers
        self.match_info = match_info or {}
        self.rel_url = SimpleNamespace(query={})

    async def json(self):
        return self._body


class _Dispatcher:
    def __init__(self):
        self.system, self.envelopes, self.visibility = [], [], []
        self.engagement = SimpleNamespace(
            mark_visible=lambda c, v: self.visibility.append(("visible", c)),
            mark_hidden=lambda c, v: self.visibility.append(("hidden", c)),
        )

    def dispatch_system(self, payload):
        self.system.append(payload)
        return {"delivered": 1}

    def dispatch_envelope(self, env):
        self.envelopes.append(env)
        return {"delivered": 1}


@pytest.fixture
def env(tmp_path):
    db = ParleyDB(tmp_path / "parley.db")
    emitted, sent = [], []
    dispatcher = _Dispatcher()

    async def send_envelope(e):
        sent.append(e)
        return True

    adapter = _adapter()
    ctx = SimpleNamespace(db=db, dispatcher=dispatcher, state_db_path=None,
                          emit_envelope=emitted.append, send_envelope=send_envelope,
                          vapid_subject="mailto:test@example.com",
                          check_http_auth=adapter._check_http_auth)
    yield SimpleNamespace(db=db, ctx=ctx, emitted=emitted, sent=sent, dispatcher=dispatcher)
    db.close()


# (name, handler, method, body, match_info, effect(env) -> list/dict that is empty until the route acts)
CASES = [
    ("push/system", routes.handle_system_push, "POST",
     {"title": "Backups are failing", "body": "x"}, None, lambda e: e.dispatcher.system),
    ("push/test", routes.handle_test, "POST", {"chat_id": "c1"}, None, lambda e: e.sent),
    ("push/subscribe", routes.handle_subscribe, "POST",
     {"endpoint": "https://push.example/1", "keys": {"p256dh": "p", "auth": "a"}}, None,
     lambda e: state.list_subscriptions(e.db)),
    ("push/subscribe-native", routes.handle_subscribe_native, "POST",
     {"platform": "ios", "token": "a" * 64}, None, lambda e: state.list_native_tokens(e.db)),
    ("push/mute", routes.handle_mute, "POST", {"chat_id": "c1", "muted": True}, None,
     lambda e: state.list_mutes(e.db)),
    ("push/prefs", routes.handle_prefs, "POST", {"key": "quiet_hours", "value": "22-7"}, None,
     lambda e: state.list_prefs(e.db)),
    ("push/visibility", routes.handle_visibility, "POST", {"chat_id": "c1", "visible": True}, None,
     lambda e: e.dispatcher.visibility),
    ("unread/seen", routes.handle_unread_seen, "POST", {"chat_id": "parley:c1"}, None, lambda e: e.emitted),
    ("unread/mark", routes.handle_unread_mark, "POST", {"chat_id": "parley:c1", "marked": True}, None,
     lambda e: e.emitted),
    ("pins", routes.handle_pins, "POST",
     {"chat_id": "c1", "msg_id": "m1", "role": "user", "text": "hi"}, None, lambda e: state.list_pins(e.db)),
    ("activity", routes.handle_activity, "POST",
     {"id": "a1", "kind": "notice", "title": "t", "body": "b"}, None, lambda e: e.emitted),
    ("user-settings", routes.handle_user_settings, "POST", {"key": "silenceSec", "value": 3}, None,
     lambda e: state.list_user_settings(e.db)),
]


@pytest.mark.parametrize("name,handler,method,body,match_info,effect", CASES, ids=[c[0] for c in CASES])
def test_protected_route_refuses_then_works(env, name, handler, method, body, match_info, effect):
    guarded = routes._require_token(env.ctx, handler)
    for headers in ({}, {"Authorization": "Bearer wrong"}):
        resp = asyncio.run(guarded(_Req(method, body, headers, match_info)))
        assert resp.status == 401, (name, headers)
        assert not effect(env), f"{name}: side effect without a valid token"
    resp = asyncio.run(guarded(_Req(method, body, {"Authorization": f"Bearer {TOKEN}"}, match_info)))
    assert 200 <= resp.status < 300, (name, resp.status, resp.text)
    assert effect(env), f"{name}: the right token did not reach the handler"


def test_pin_and_activity_deletes_need_the_token(env):
    state.upsert_pin(env.db, chat_id="c1", msg_id="m1", role="user", text="hi", timestamp=None)
    state.upsert_activity_item(env.db, id="a1", chat_id=None, kind="notice", title="t", body="b")
    pin_del = routes._require_token(env.ctx, routes.handle_pin_delete)
    act_del = routes._require_token(env.ctx, routes.handle_activity_delete)
    clear = routes._require_token(env.ctx, routes.handle_activity_clear)
    for h in ({}, {"Authorization": "Bearer wrong"}):
        assert asyncio.run(pin_del(_Req("DELETE", None, h, {"chat_id": "c1", "msg_id": "m1"}))).status == 401
        assert asyncio.run(act_del(_Req("DELETE", None, h, {"item_id": "a1"}))).status == 401
        assert asyncio.run(clear(_Req("POST", {}, h))).status == 401
    assert state.list_pins(env.db) and state.list_activity_items(env.db)
    ok = {"Authorization": f"Bearer {TOKEN}"}
    assert asyncio.run(pin_del(_Req("DELETE", None, ok, {"chat_id": "c1", "msg_id": "m1"}))).status == 200
    assert asyncio.run(act_del(_Req("DELETE", None, ok, {"item_id": "a1"}))).status == 200
    assert not state.list_pins(env.db) and not state.list_activity_items(env.db)


def test_a_ctx_without_a_checker_serves_nothing(env):
    """Fail closed: the gate never defers to 'no checker configured'."""
    del env.ctx.check_http_auth
    guarded = routes._require_token(env.ctx, routes.handle_system_push)
    resp = asyncio.run(guarded(_Req("POST", {"title": "t", "body": "b"}, {"Authorization": f"Bearer {TOKEN}"})))
    assert resp.status == 401 and json.loads(resp.text) == {"error": "unauthorized"}
    assert env.dispatcher.system == []
