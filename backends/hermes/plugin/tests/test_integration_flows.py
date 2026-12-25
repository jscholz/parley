"""parley_integration_flows — actions, redirect origin, the 0.23 catalog add, routes.
Connect / Add by URL / Remove against both hermes lines: test_integration_backends.py."""
from __future__ import annotations

import asyncio
import sys
import types

import pytest

from .. import parley_integration_backends as backends
from .. import parley_integration_flows as flows
from .. import parley_integrations as integ
from .. import parley_route_health as hr
from .test_integrations import home  # noqa: F401  (fixture: stubbed hermes + tmp home)


def _run(c):
    return asyncio.new_event_loop().run_until_complete(c)


def test_actions_only_on_oauth_capable_mcp_items(home):
    items = {it["id"]: it for it in integ.list_items()}
    attio = items["int-mcp-attio"]["integration"]
    assert attio["actions"][0] == {"id": "connect", "label": "Reconnect", "flow": "oauth"}
    ids = lambda key: [a["id"] for a in items[key]["integration"]["actions"]]
    assert ids("int-mcp-attio") == ["connect", "remove"]
    assert ids("int-mcp-notion") == ["remove"]          # stdio: env keys, not OAuth
    assert ids("int-mcp-linear") == ["remove"]          # header auth
    assert attio["actions"][1]["flow"] == "confirm" and attio["actions"][1]["danger"] is True
    assert "actions" not in items["int-platform-telegram"]["integration"]
    assert [a["id"] for a in items["int-custom-linkedin-harness"]["integration"]["actions"]] == ["remove"]


def test_redirect_origin_is_a_bare_https_origin(home, monkeypatch):
    monkeypatch.delenv("PARLEY_PUBLIC_ORIGIN", raising=False)
    assert flows.redirect_origin("https://Server.example.ts.net:3001/") == "https://server.example.ts.net:3001"
    assert flows.redirect_origin("http://127.0.0.1:3001") == "http://127.0.0.1:3001"
    for bad in ("javascript:alert(1)", "https://x.example/path", "http://server.example.ts.net", "https://u:p@x.example", "", None):
        with pytest.raises(flows.FlowError):
            flows.redirect_origin(bad)
    for bad in ("https://:secret" + "@evil.example", "https://" + "@evil.example", "https://evil.example?x", "https://evil.example#h",
                "https://[::1%25eth0]", "https://evil.example\\@good.example"):
        with pytest.raises(flows.FlowError):
            flows.redirect_origin(bad)
    assert flows.redirect_uri("att io", "https://h.example") == "https://h.example/api/parley/integrations/oauth/callback/att%20io"
    # When the agent knows its public address(es), nothing else is accepted (loopback still is).
    monkeypatch.setenv("PARLEY_PUBLIC_ORIGIN", "https://pub.example")
    assert flows.redirect_origin(None) == "https://pub.example"
    assert flows.redirect_origin("https://PUB.example/") == "https://pub.example"
    assert flows.redirect_origin("http://127.0.0.1:3001") == "http://127.0.0.1:3001"
    with pytest.raises(flows.FlowError, match="configured addresses"):
        flows.redirect_origin("https://attacker.example")
    monkeypatch.setenv("PARLEY_TRUSTED_ORIGINS", "https://other.example")
    assert flows.redirect_origin("https://other.example") == "https://other.example"
    # NEW-3: an explicit default port is the same origin, on either side.
    monkeypatch.setenv("PARLEY_PUBLIC_ORIGIN", "https://pub.example:443")
    assert flows.redirect_origin("https://pub.example") == "https://pub.example"
    assert flows.redirect_origin("https://pub.example:443") == "https://pub.example"
    assert flows.redirect_origin("http://127.0.0.1:80") == "http://127.0.0.1"
    assert flows.redirect_origin("http://[0:0:0:0:0:0:0:1]:3001") == "http://[::1]:3001"
    with pytest.raises(flows.FlowError):
        flows.redirect_origin("https://pub.example:")


@pytest.fixture()
def catalog_env(home, monkeypatch):
    D = types.SimpleNamespace
    class Spec:
        def __init__(self, name, prompt, secret=True, required=True):
            self.name, self.prompt, self.secret, self.required = name, prompt, secret, required
    entries = [
        D(name="linear", description="Issues and projects", source="https://linear.app", auth=D(type="oauth", env=[]), transport=D(type="http"), install=None),
        D(name="asana", description="Tasks", source="", auth=D(type="oauth", env=[Spec("ASANA_CLIENT_ID", "Asana client id", secret=False), Spec("ASANA_CLIENT_SECRET", "Asana client secret")]), transport=D(type="http"), install=None),
        D(name="context7", description="Docs", source="", auth=D(type="none", env=[]), transport=D(type="http"), install=None),
    ]
    m_cat = types.ModuleType("hermes_cli.mcp_catalog")
    m_cat.list_catalog = lambda: entries
    m_cat.installed_servers = lambda: {"attio": {}, "notion": {}}
    m_cat.get_entry = lambda name: next((e for e in entries if e.name == name), None)
    state = {"installed": [], "env": {}}
    def _install(entry, enable=True, preloaded_env=None):
        if entry.name == "context7":
            raise RuntimeError("config rejected")
        state["installed"].append((entry.name, enable, dict(preloaded_env or {})))
    m_cat.install_entry = _install
    monkeypatch.setitem(sys.modules, "hermes_cli.mcp_catalog", m_cat)
    cfg = sys.modules["hermes_cli.config"]
    cfg.save_env_value = lambda k, v: state["env"].__setitem__(k, v)
    cfg.validate_env_var_name_for_write = lambda k: None
    flows._flows.clear()
    backends.use(backends.LegacyHermes())
    yield state
    backends.use(None)


def test_catalog_lists_addable_entries(catalog_env):
    cat = {c["provider"]: c for c in flows.catalog()}
    assert cat["linear"]["setup"] == "oauth" and cat["linear"]["installed"] is False and cat["linear"]["docs_url"] == "https://linear.app"
    assert cat["asana"]["setup"] == "oauth" and [f["id"] for f in cat["asana"]["fields"]] == ["ASANA_CLIENT_ID", "ASANA_CLIENT_SECRET"]
    assert cat["asana"]["fields"][0]["secret"] is False and cat["asana"]["fields"][1]["secret"] is True
    assert cat["context7"]["setup"] == "none"


def test_add_validates_fields_and_installs_in_background(catalog_env):
    with pytest.raises(flows.FlowError, match="missing: ASANA_CLIENT_ID, ASANA_CLIENT_SECRET"):
        flows.start_add("asana", {})
    with pytest.raises(flows.FlowError, match="does not declare"):
        flows.start_add("linear", {"EVIL": "x"})
    with pytest.raises(flows.FlowError) as ei:
        flows.start_add("nope", {})
    assert ei.value.status == 404
    view = flows.start_add("asana", {"ASANA_CLIENT_ID": "id1", "ASANA_CLIENT_SECRET": "sec"})
    assert view["kind"] == "install" and view["item_id"] == "int-mcp-asana"
    flows.get_flow(view["flow_id"]).worker_done.wait(5)
    final = flows.get_flow(view["flow_id"]).view()
    assert final["status"] == "done" and "Connect" in final["message"]
    assert catalog_env["env"] == {"ASANA_CLIENT_SECRET": "sec"}                 # only secrets go to .env
    assert catalog_env["installed"] == [("asana", True, {"ASANA_CLIENT_ID": "id1", "ASANA_CLIENT_SECRET": "sec"})]
    bad = flows.start_add("context7", {})
    flows.get_flow(bad["flow_id"]).worker_done.wait(5)
    assert flows.get_flow(bad["flow_id"]).view()["status"] == "error"


class _Adapter:
    def _check_http_auth(self, r): return True


class _Req:
    def __init__(self, match=None, query=None, body=None):
        self.match_info = match or {}; self.query = query or {}; self._body = body
    async def json(self):
        if self._body is None: raise ValueError("no body")
        return self._body


def test_routes(catalog_env):
    import json
    r = _run(hr.handle_catalog(_Adapter(), _Req()))
    assert r.status == 200 and {c["provider"] for c in json.loads(r.text)["data"]} == {flows.ADD_BY_URL, "linear", "asana", "context7"}
    r = _run(hr.handle_item_action(_Adapter(), _Req({"check_id": "int-mcp-notion", "action": "connect"}, body={})))
    assert r.status == 400
    r = _run(hr.handle_item_action(_Adapter(), _Req({"check_id": "int-custom-linkedin-harness", "action": "test"}, body={})))
    assert r.status == 200 and json.loads(r.text)["item"]["worst"] == "OK"
    r = _run(hr.handle_catalog_add(_Adapter(), _Req({"provider": "linear"}, body={"env": {}})))
    assert r.status == 202 and json.loads(r.text)["kind"] == "install"
    flows.get_flow(json.loads(r.text)["flow_id"]).worker_done.wait(5)      # no thread outlives the test
    r = _run(hr.handle_flow_cancel(_Adapter(), _Req({"flow_id": "zzz"})))
    assert json.loads(r.text)["status"] == "expired"
    r = _run(hr.handle_flow_status(_Adapter(), _Req({"flow_id": "zzz"})))
    assert r.status == 404
