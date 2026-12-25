"""Integrations flows behind the version seam: the hermes-1.0 adapter (hermes'
own OAuth worker, mcp_ops, runtime reload), add-by-URL, Remove, and backend
selection — hermes stubbed, the flow document and routes real."""
from __future__ import annotations

import asyncio
import contextlib
import json
import sys
import threading
import types

import pytest

from .. import parley_integration_backends as backends
from .. import parley_integration_flows as flows
from .. import parley_integrations as integ
from .. import parley_route_health as hr
from . import fake_dashboard_oauth as fake
from .test_integrations import home  # noqa: F401  (fixture: stubbed hermes + tmp home)


def _run(c):
    return asyncio.new_event_loop().run_until_complete(c)


def _cfg():
    return sys.modules["hermes_cli.config"].load_config()


class _AuthRequired(Exception):
    pass


@pytest.fixture()
def h1(home, monkeypatch):
    """hermes 1.0 surface: tools.mcp.auth.flows, tools.connectors.mcp_oauth
    (run_worker / cancel_attempt / _ACTIVE), tools.connectors.mcp_ops,
    tools.mcp.manager / runtime, tools.mcp.auth.storage."""
    st = {"workers": [], "reloads": [], "plain": [], "saved": [], "removed": [], "tokens_removed": [], "cancelled": []}
    mods = {n: types.ModuleType(n) for n in (
        "tools", "tools.mcp", "tools.mcp.auth", "tools.mcp.auth.flows", "tools.mcp.auth.storage", "tools.mcp.manager",
        "tools.mcp.runtime", "tools.connectors", "tools.connectors.mcp_oauth", "tools.connectors.mcp_ops")}
    for n in ("tools", "tools.mcp", "tools.mcp.auth", "tools.connectors"):
        mods[n].__path__ = []  # type: ignore[attr-defined]
    fl = mods["tools.mcp.auth.flows"]
    fl.DashboardOAuthFlow, fl.exception_message = fake.DashboardOAuthFlow, fake.exception_message
    fl.dashboard_oauth_flow, fl.get_dashboard_oauth_flow = fake.dashboard_oauth_flow, fake.get_dashboard_oauth_flow
    mo = mods["tools.connectors.mcp_oauth"]
    mo._COMMIT_GUARD, mo._ACTIVE = threading.Lock(), {}

    def run_worker(hermes_home, server_name, cfg, reconnect_live, *, flow, on_done=None, env=None,
                   on_commit=None, reuse_saved=False, origin="user"):
        st["workers"].append({"home": hermes_home, "server": server_name, "cfg": dict(cfg), "reconnect_live": reconnect_live,
                              "redirect_uri": flow.redirect_uri, "origin": origin, "reuse_saved": reuse_saved,
                              "active": mo._ACTIVE.get((hermes_home, server_name)) is flow})
        try:
            with fake.dashboard_oauth_flow(flow):
                asyncio.run(flow.publish_authorization_url("https://idp.example/authorize?client_id=dcr-1&state=S1"))
                code, _s, _i = asyncio.run(flow.wait_for_callback(timeout=5))
                if code == "bad":
                    raise RuntimeError("token exchange failed: invalid_grant")
                st["saved"].append((server_name, dict(cfg)))
                flow.tools = [{"name": "lookup", "description": "Look up"}]
                flow.mark_approved()
        except Exception as exc:
            flow.mark_error(fake.exception_message(exc))
        finally:
            flow.mark_worker_done()
            with mo._COMMIT_GUARD:
                if mo._ACTIVE.get((hermes_home, server_name)) is flow:
                    mo._ACTIVE.pop((hermes_home, server_name))
    mo.run_worker = run_worker

    def cancel_attempt(flow):
        st["cancelled"].append(flow.flow_id)
        flow.mark_error("canceled", cancelled=True)
        return False
    mo.cancel_attempt = cancel_attempt
    mods["tools.mcp.manager"].retry_mcp_connections_now = lambda: st["reloads"].append("retry")
    ops = mods["tools.connectors.mcp_ops"]
    ops.reconcile_and_register_server = lambda name: st["reloads"].append(name) or True

    def plain(name, cfg, env):
        st["plain"].append((name, dict(cfg), dict(env)))
        if "needs-signin" in cfg["url"] or "late-auth" in cfg["url"]:
            raise _AuthRequired("401 Unauthorized")
        if "broken" in cfg["url"]:
            raise RuntimeError("Not Found")
        _cfg()["mcp_servers"][name] = dict(cfg)
        return types.SimpleNamespace(probed_tools=("ping", "echo"), registered=True, registration_error="")
    ops.probe_and_commit_plain_install = plain

    def remove_plain(name):
        _cfg()["mcp_servers"].pop(name)
        st["removed"].append(name)
    ops.remove_plain_server = remove_plain
    mods["tools.mcp.auth.storage"].remove_oauth_tokens = lambda name: st["tokens_removed"].append(name)
    for n, m in mods.items():
        monkeypatch.setitem(sys.modules, n, m)
    mods["tools"].mcp, mods["tools"].connectors = mods["tools.mcp"], mods["tools.connectors"]
    mc = sys.modules["hermes_cli.mcp_config"]
    mc._get_mcp_servers = lambda: dict(_cfg()["mcp_servers"])
    mc.probe_failure_class = lambda exc: "auth_required" if isinstance(exc, _AuthRequired) else "connect_failed"

    def save(name, cfg):
        st["saved"].append((name, dict(cfg)))
        _cfg()["mcp_servers"][name] = dict(cfg)
        return True
    mc._save_mcp_server = save
    probed: list = []
    st["asked"] = probed
    monkeypatch.setattr(flows, "asks_for_oauth", lambda url: probed.append(url) or "needs-signin" in url)
    flows._flows.clear()
    backends.use(backends.Hermes1())
    yield st
    backends.use(None)


def test_hermes1_oauth_redirects_through_the_proxy_and_hot_loads(h1):
    view = _run(flows.start_oauth("int-mcp-attio", "https://agent.example.ts.net:3001"))
    assert view["status"] == "waiting" and view["authorization_url"].startswith("https://idp.example/authorize")
    w = h1["workers"][0]
    assert w["redirect_uri"] == "https://agent.example.ts.net:3001/api/parley/integrations/oauth/callback/attio"
    assert w["reconnect_live"] is True and w["origin"] == "user" and w["reuse_saved"] is False
    assert w["active"] is True                       # registered like hermes' own start(): remove/newer attempts fence it
    assert w["cfg"]["auth"] == "oauth" and w["home"] == str(integ.hermes_home())
    r = flows.deliver_callback("attio", code="abc", state="S1", error=None)
    assert r["ok"] is True
    fid = view["flow_id"]
    flows.get_flow(fid).worker_done.wait(5)
    assert flows.get_flow(fid).view()["status"] == "done"
    assert h1["reloads"] == ["retry", "attio"]       # backoff cleared, then reconciled + registered
    integ.invalidate_list_cache()
    it = {i["id"]: i for i in integ.list_items()}["int-mcp-attio"]
    assert it["worst"] == "OK" and "lookup" in it["report"]


def test_hermes1_oauth_failure_and_cancel(h1):
    view = _run(flows.start_oauth("int-mcp-attio", None))
    flows.deliver_callback("attio", code="bad", state="S1", error=None)
    flows.get_flow(view["flow_id"]).worker_done.wait(5)
    final = flows.get_flow(view["flow_id"]).view()
    assert final["status"] == "error" and "invalid_grant" in final["error"]
    assert h1["reloads"] == []                       # nothing to load after a failed sign-in
    view = _run(flows.start_oauth("int-mcp-attio", None))
    assert flows.cancel_flow(view["flow_id"])["status"] == "cancelled"
    assert h1["cancelled"] == [view["flow_id"]]      # hermes' cancel_attempt (commit fence), not a bare mark_error
    flows.get_flow(view["flow_id"]).worker_done.wait(5)
    assert flows.get_flow(view["flow_id"]).view()["status"] == "cancelled"


def _settle(view):
    flows.get_flow(view["flow_id"]).worker_done.wait(5)
    return flows.get_flow(view["flow_id"]).view()


def test_add_by_url_is_in_every_catalog_and_hermes1_has_nothing_else(h1):
    cat = flows.catalog()
    assert [c["provider"] for c in cat] == [flows.ADD_BY_URL]
    assert [f["id"] for f in cat[0]["fields"]] == ["name", "url"] and all(f["secret"] is False for f in cat[0]["fields"])


def test_add_by_url_plain_server_is_saved_and_loaded(h1):
    view = flows.start_add(flows.ADD_BY_URL, {"name": "Tickets", "url": "https://mcp.tickets.example/mcp"})
    assert view["kind"] == "install" and view["item_id"] == "int-mcp-tickets" and view["status"] == "waiting"
    final = _settle(view)
    assert final["status"] == "done" and "2 tool(s)" in final["message"]
    assert h1["plain"] == [("tickets", {"url": "https://mcp.tickets.example/mcp"}, {})]
    integ.invalidate_list_cache()
    it = {i["id"]: i for i in integ.list_items()}["int-mcp-tickets"]
    assert it["worst"] == "OK" and "echo" in it["report"]
    assert [a["id"] for a in it["integration"]["actions"]] == ["connect", "remove"]


def test_add_by_url_server_that_asks_for_signin_is_saved_as_oauth(h1):
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "crm", "url": "https://needs-signin.example/mcp"}))
    assert final["status"] == "done" and "press Connect" in final["message"]
    assert ("crm", {"url": "https://needs-signin.example/mcp", "auth": "oauth"}) in h1["saved"]
    assert h1["plain"] == []          # the 401 + Bearer answer short-cuts hermes' slow plain probe
    integ.invalidate_list_cache()
    it = {i["id"]: i for i in integ.list_items()}["int-mcp-crm"]
    assert it["worst"] == "WARN" and it["integration"]["connected"] is False
    assert it["integration"]["actions"][0] == {"id": "connect", "label": "Connect", "flow": "oauth"}


def test_add_by_url_falls_back_to_hermes_auth_classification(h1):
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "late", "url": "https://late-auth.example/mcp"}))
    assert final["status"] == "done" and "press Connect" in final["message"]
    assert _cfg()["mcp_servers"]["late"] == {"url": "https://late-auth.example/mcp", "auth": "oauth"}


def test_add_by_url_unreachable_server_saves_nothing(h1):
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "nope", "url": "https://broken.example/mcp"}))
    assert final["status"] == "error" and "Not Found" in final["error"]
    assert "nope" not in _cfg()["mcp_servers"] and not h1["saved"]


@pytest.mark.parametrize("env,status,msg", [
    ({"name": "Bad Name", "url": "https://x.example"}, 400, "name"),
    ({"name": "x" * 25, "url": "https://x.example"}, 400, "name"),
    ({"name": "ok", "url": "ftp://x.example"}, 400, "https://"),
    ({"name": "ok", "url": "https://user:pw@x.example/mcp"}, 400, "credentials"),
    ({"name": "ok", "url": "https://x.example", "TOKEN": "s"}, 400, "does not declare"),
    ({"name": "attio", "url": "https://x.example"}, 409, "already configured"),
])
def test_add_by_url_validates(h1, env, status, msg):
    with pytest.raises(flows.FlowError, match=msg) as ei:
        flows.start_add(flows.ADD_BY_URL, env)
    assert ei.value.status == status


def test_hermes1_remove_deletes_config_tokens_and_cached_result(h1):
    integ.cache().put("int-mcp-attio", "OK", "connected · 1 tool(s)")
    out = _run(flows.run_action("int-mcp-attio", "remove", {}))
    assert out == {"flow_id": None, "kind": "confirm", "status": "done", "message": "'attio' removed."}
    assert h1["removed"] == ["attio"] and h1["tokens_removed"] == ["attio"]
    assert integ.cache().get("int-mcp-attio") is None
    integ.invalidate_list_cache()
    assert "int-mcp-attio" not in {i["id"] for i in integ.list_items()}


def test_legacy_remove_tears_down_live_before_deleting_tokens(home, monkeypatch):
    order: list = []
    mc = sys.modules["hermes_cli.mcp_config"]
    mc._remove_mcp_server = lambda name: order.append(("config", name)) or _cfg()["mcp_servers"].pop(name, None) is not None
    mgr = types.ModuleType("tools.mcp_oauth_manager")
    mgr.get_manager = lambda: types.SimpleNamespace(remove=lambda name: order.append(("tokens", name)))
    disc = types.ModuleType("tools.mcp_tool_discovery")
    disc.reconcile_mcp_servers_with_config = lambda: order.append(("reconcile",)) or {}
    loop = types.ModuleType("tools.mcp_tool_loop")
    loop.reconnect_mcp_server = lambda name: order.append(("reconnect", name))    # must NOT run for a removal
    tools_pkg = types.ModuleType("tools"); tools_pkg.__path__ = []  # type: ignore[attr-defined]
    tools_pkg.mcp_tool_discovery = disc
    for n, m in (("tools", tools_pkg), ("tools.mcp_oauth_manager", mgr), ("tools.mcp_tool_discovery", disc),
                 ("tools.mcp_tool_loop", loop)):
        monkeypatch.setitem(sys.modules, n, m)
    backends.use(backends.LegacyHermes())
    try:
        _run(flows.run_action("int-mcp-linear", "remove", {}))
        assert order == [("config", "linear"), ("reconcile",), ("tokens", "linear")]
        with pytest.raises(flows.FlowError) as ei:
            _run(flows.run_action("int-mcp-linear", "remove", {}))
        assert ei.value.status == 404
    finally:
        backends.use(None)


def test_routes_add_by_url_and_remove(h1):
    class _A:
        def _check_http_auth(self, r): return True

    class _R:
        def __init__(self, match=None, body=None):
            self.match_info, self.query, self._b = match or {}, {}, body
        async def json(self): return self._b
    r = _run(hr.handle_catalog(_A(), _R()))
    assert [c["provider"] for c in json.loads(r.text)["data"]] == [flows.ADD_BY_URL]
    r = _run(hr.handle_catalog_add(_A(), _R({"provider": flows.ADD_BY_URL},
                                            {"env": {"name": "docs", "url": "https://docs.example/mcp"}, "origin": "https://h"})))
    assert r.status == 202
    final = _settle(json.loads(r.text))
    assert final["status"] == "done"
    r = _run(hr.handle_item_action(_A(), _R({"check_id": "int-mcp-docs", "action": "remove"}, {})))
    assert r.status == 200 and json.loads(r.text)["status"] == "done"


def test_asks_for_oauth_reads_401_bearer(monkeypatch):
    import io
    import urllib.error
    import urllib.request
    answers = {}

    def fake_open(req, timeout=None):
        code, hdrs = answers[req.full_url]
        if code == 200:
            return contextlib.nullcontext(io.BytesIO(b"{}"))
        raise urllib.error.HTTPError(req.full_url, code, "x", hdrs, io.BytesIO(b""))
    monkeypatch.setattr(urllib.request, "urlopen", fake_open)
    answers["https://a/mcp"] = (401, {"WWW-Authenticate": 'Bearer resource_metadata="https://a/.well-known/x"'})
    answers["https://b/mcp"] = (401, {"WWW-Authenticate": "Basic realm=x"})
    answers["https://c/mcp"] = (200, {})
    answers["https://d/mcp"] = (404, {})
    assert flows.asks_for_oauth("https://a/mcp") is True
    assert flows.asks_for_oauth("https://b/mcp") is False      # header/basic auth: not a browser sign-in
    assert flows.asks_for_oauth("https://c/mcp") is False
    assert flows.asks_for_oauth("https://d/mcp") is False


def test_select_by_capability(monkeypatch):
    def stub(*names):
        for n in list(sys.modules):
            if n == "tools" or n.startswith("tools."):
                monkeypatch.delitem(sys.modules, n, raising=False)
        pkgs = {"tools"} | {n.rsplit(".", 1)[0] for n in names} | {n.rsplit(".", 2)[0] for n in names if n.count(".") > 1}
        for n in sorted(pkgs | set(names)):
            m = types.ModuleType(n)
            if n in pkgs:
                m.__path__ = []  # type: ignore[attr-defined]
            monkeypatch.setitem(sys.modules, n, m)
    stub("tools.mcp.auth.flows", "tools.connectors.mcp_oauth")
    assert isinstance(backends.select(), backends.Hermes1)
    stub("tools.mcp_dashboard_oauth")
    monkeypatch.setitem(sys.modules, "tools.mcp", None)          # 0.23: no tools/mcp package
    assert isinstance(backends.select(), backends.LegacyHermes)
    stub()
    monkeypatch.setitem(sys.modules, "tools.mcp", None)
    monkeypatch.setitem(sys.modules, "tools.mcp_dashboard_oauth", None)
    assert type(backends.select()) is backends.Backend


def test_no_backend_answers_501_but_add_by_url_is_listed(home, monkeypatch):
    monkeypatch.setattr(flows, "asks_for_oauth", lambda url: False)
    backends.use(backends.Backend())
    try:
        with pytest.raises(flows.FlowError) as ei:
            _run(flows.start_oauth("int-mcp-attio", None))
        assert ei.value.status == 501
        assert [c["provider"] for c in flows.catalog()] == [flows.ADD_BY_URL]
        final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "x1", "url": "https://x.example/mcp"}))
        assert final["status"] == "error" and "cannot add" in final["error"]
    finally:
        backends.use(None)
