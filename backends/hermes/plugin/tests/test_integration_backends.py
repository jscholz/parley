"""Integrations flows over the version seam, against a stateful fake of each
hermes line (config, token store, live server set, IdP). Assertions are on
what a user or the agent would observe: flow documents, config, tokens, the
live set, the pane's rows — not on which fake function was called.

Every test that is not line-specific runs on both lines (``line`` param)."""
from __future__ import annotations

import asyncio
import json
import logging
import secrets
import sys
import threading
import time
import types

import pytest

from .. import parley_integration_backends as backends
from .. import parley_integration_flows as flows
from .. import parley_integrations as integ
from .. import parley_route_health as hr
from .. import parley_url_guard as guard
from . import fake_dashboard_oauth as fake
from .test_integrations import home  # noqa: F401  (fixture: stubbed hermes + tmp home)

ORIGIN = "https://agent.example.ts.net"


def _run(c):
    return asyncio.new_event_loop().run_until_complete(c)


def _cfg():
    return sys.modules["hermes_cli.config"].load_config()


class _AuthRequired(Exception):
    pass


class World:
    """One fake hermes: what is on disk and what is live."""

    def __init__(self, line: str):
        self.line = line
        self.tokens: dict = {}             # server -> {"access_token", "refresh_token", "client_id"}
        self.live: set = set()             # servers the running gateway serves
        self.registrations: list = []      # redirect_uris the IdP saw registered (DCR), in order
        self.codes: dict = {}              # code -> verifier the IdP expects
        self.secrets_seen: list = []       # every token / code / verifier value minted
        self.reject_save: set = set()
        self.publish_url = "https://idp.example/authorize?client_id={cid}&redirect_uri={ru}&state={state}&code_challenge=c"
        self.token_cleanup_fails = False
        self.plain_registered = True
        self.never_publish = False
        self.save_gate = None              # an Event: hermes' plain probe blocks on it (simulates a slow probe)
        self.discovery_error = ""
        self.registers: list = []          # 0.23 register_mcp_servers calls

    @property
    def servers(self) -> dict:
        return _cfg()["mcp_servers"]


def _install_world(monkeypatch, w: World) -> None:
    from urllib.parse import quote
    mods: dict = {}

    def mod(name: str, pkg: bool = False):
        m = types.ModuleType(name)
        if pkg:
            m.__path__ = []  # type: ignore[attr-defined]
        mods[name] = m
        return m
    tools = mod("tools", True)
    conn = mod("tools.connectors", True)
    mo = mod("tools.connectors.mcp_oauth")
    mo._COMMIT_GUARD, mo._ACTIVE = threading.Lock(), {}

    def run_worker(hermes_home, server_name, cfg, reconnect_live, *, flow, on_done=None, env=None, on_commit=None,
                   reuse_saved=False, **kw):
        """hermes' worker, as far as Parley can observe it: drop the old grant
        and client registration, DCR with the flow's redirect URI, wait for the
        browser, commit (unless cancelled), reconnect a server already live."""
        backup = dict(w.tokens.get(server_name) or {})
        w.tokens.pop(server_name, None)
        committed = False
        try:
            if w.never_publish:
                time.sleep(3)
                raise RuntimeError("no authorization URL")
            cid = "dcr-" + secrets.token_hex(3)
            w.registrations.append(flow.redirect_uri)
            state = secrets.token_urlsafe(16)
            asyncio.run(flow.publish_authorization_url(w.publish_url.format(cid=cid, ru=quote(flow.redirect_uri, safe=""), state=state)))
            code, _s, _i = asyncio.run(flow.wait_for_callback(timeout=5))
            if code not in w.codes:
                raise RuntimeError("token exchange failed: invalid_grant")
            with mo._COMMIT_GUARD:
                if flow.cancelled:
                    raise RuntimeError("canceled")
                if server_name in w.reject_save:
                    raise RuntimeError(f"'{server_name}' was rejected: suspicious command/args configuration")
                at, rt = "at-" + secrets.token_urlsafe(8), "rt-" + secrets.token_urlsafe(8)
                w.secrets_seen += [at, rt]
                w.tokens[server_name] = {"access_token": at, "refresh_token": rt, "client_id": cid}
                w.servers[server_name] = dict(cfg)
                flow.committed = committed = True
            flow.tools = [] if w.discovery_error else [{"name": "lookup", "description": "Look up"}]
            flow.discovery_error = w.discovery_error
            flow.mark_approved()
        except Exception as exc:
            if not committed:
                if backup:
                    w.tokens[server_name] = backup
            flow.mark_error(fake.exception_message(exc))
        finally:
            flow.mark_worker_done()
            with mo._COMMIT_GUARD:
                if mo._ACTIVE.get((hermes_home, server_name)) is flow:
                    mo._ACTIVE.pop((hermes_home, server_name))
    mo.run_worker = run_worker

    def cancel_attempt(flow):
        with mo._COMMIT_GUARD:
            if getattr(flow, "committed", False):
                return True
            flow.cancelled = True
        flow.mark_error("canceled", cancelled=True)
        return False
    mo.cancel_attempt = cancel_attempt
    tools.connectors, conn.mcp_oauth = conn, mo
    mc = sys.modules["hermes_cli.mcp_config"]
    mc._get_mcp_servers = lambda: dict(w.servers)

    def save(name, cfg):
        if name in w.reject_save:
            return False
        w.servers[name] = dict(cfg)
        return True
    mc._save_mcp_server = save
    mc._remove_mcp_server = lambda name: w.servers.pop(name, None) is not None
    mc.probe_failure_class = lambda exc: "auth_required" if isinstance(exc, _AuthRequired) else "connect_failed"

    def probe_single(name, cfg, connect_timeout=None, details=None):
        if w.save_gate is not None:
            w.save_gate.wait(10)
        if "basic-auth" in cfg["url"]:
            raise _AuthRequired("401 Basic")
        if "needs-signin" in cfg["url"] or "late-auth" in cfg["url"]:
            raise _AuthRequired("401")
        if "broken" in cfg["url"]:
            raise RuntimeError("Not Found: internal stack detail at 10.1.2.3:8080")
        return [("ping", "Ping"), ("echo", "Echo")]
    mc._probe_single_server = probe_single

    def reconcile():
        added = sorted(n for n, c in w.servers.items() if n not in w.live and c.get("enabled", True) is not False
                       and (c.get("auth") != "oauth" or n in w.tokens))
        removed = sorted(n for n in w.live if n not in w.servers)
        w.live = (w.live - set(removed)) | set(added)
        return {"added": added, "removed": removed, "pending": []}

    def remove_tokens(name):
        if w.token_cleanup_fails:
            raise PermissionError("EACCES on mcp-tokens")
        w.tokens.pop(name, None)

    if w.line == "1.0":
        mcp = mod("tools.mcp", True)
        auth = mod("tools.mcp.auth", True)
        fl = mod("tools.mcp.auth.flows")
        fl.DashboardOAuthFlow, fl.exception_message = fake.DashboardOAuthFlow, fake.exception_message
        fl.dashboard_oauth_flow, fl.get_dashboard_oauth_flow = fake.dashboard_oauth_flow, fake.get_dashboard_oauth_flow
        stg = mod("tools.mcp.auth.storage")
        stg.HermesTokenStorage = lambda name, **kw: types.SimpleNamespace(has_cached_tokens=lambda: name in w.tokens)
        stg.remove_oauth_tokens = remove_tokens
        ops = mod("tools.connectors.mcp_ops")

        def plain(name, cfg, env):
            tools_ = probe_single(name, cfg)
            w.servers[name] = dict(cfg)
            if w.plain_registered:
                w.live.add(name)
            return types.SimpleNamespace(probed_tools=tuple(t for t, _ in tools_), registered=w.plain_registered,
                                         registration_error="" if w.plain_registered else "connect timed out")
        ops.probe_and_commit_plain_install = plain

        def remove_plain(name):
            with mo._COMMIT_GUARD:                   # hermes' fence_server_mutation
                stale = mo._ACTIVE.pop((str(integ.hermes_home()), name), None)
                if stale is not None:
                    stale.cancelled = True
                w.servers.pop(name)
            if stale is not None:
                stale.mark_error("canceled", cancelled=True)
            try:
                remove_tokens(name)
            except Exception:
                pass                                 # hermes swallows token-cleanup errors here
            reconcile()
        ops.remove_plain_server = remove_plain

        def reg(name):
            reconcile()
            if name in w.servers and w.servers[name].get("enabled", True) is not False:
                w.live.add(name)
                return True
            return False
        ops.reconcile_and_register_server = reg
        tools.mcp, mcp.auth, auth.flows, auth.storage, conn.mcp_ops = mcp, auth, fl, stg, ops
    else:
        dash = mod("tools.mcp_dashboard_oauth")
        dash.DashboardOAuthFlow, dash.exception_message = fake.DashboardOAuthFlow, fake.exception_message
        dash.dashboard_oauth_flow, dash.get_dashboard_oauth_flow = fake.dashboard_oauth_flow, fake.get_dashboard_oauth_flow
        mo_ = mod("tools.mcp_oauth")
        mo_.HermesTokenStorage = lambda name, **kw: types.SimpleNamespace(has_cached_tokens=lambda: name in w.tokens)
        mo_.login_connect_timeout = lambda cfg: 5.0
        import contextlib
        mo_.suppress_interactive_oauth = lambda: contextlib.nullcontext()
        mgr = mod("tools.mcp_oauth_manager")
        mgr.get_manager = lambda: types.SimpleNamespace(remove=remove_tokens)
        disc = mod("tools.mcp_tool_discovery")
        disc.reconcile_mcp_servers_with_config = reconcile
        disc.register_mcp_servers = lambda servers: (w.registers.append(sorted(servers)), w.live.update(servers))
        disc.mcp_servers_ready = lambda: sorted(w.live)
        disc._clear_connect_failure = lambda name: None
        tools.mcp_dashboard_oauth, tools.mcp_oauth, tools.mcp_oauth_manager, tools.mcp_tool_discovery = dash, mo_, mgr, disc
    # Only this fake hermes is importable: a real hermes' tools.* (the gateway's own
    # hermes, already imported by other tests) must not leak into the fake line.
    for k in [k for k in sys.modules if (k == "tools" or k.startswith("tools.")) and k not in mods]:
        monkeypatch.delitem(sys.modules, k, raising=False)
    if w.line == "0.23":
        monkeypatch.setitem(sys.modules, "tools.mcp", None)
    for n, m in mods.items():
        monkeypatch.setitem(sys.modules, n, m)


def _browser_code(w: World) -> str:
    code = "code-" + secrets.token_urlsafe(8)
    w.codes[code] = "verifier-" + secrets.token_urlsafe(8)
    w.secrets_seen += [code, w.codes[code]]
    return code


def _state(view: dict) -> str:
    from urllib.parse import parse_qs, urlparse
    return parse_qs(urlparse(view["authorization_url"]).query)["state"][0]


@pytest.fixture(params=["0.23", "1.0"])
def world(request, home, monkeypatch):
    w = World(request.param)
    _install_world(monkeypatch, w)
    monkeypatch.delenv("PARLEY_PUBLIC_ORIGIN", raising=False)
    # Hermetic: the one pinned probe Parley makes is faked per URL; names resolve to fixed addresses.
    hosts = {"mcp.tickets.example": "93.184.216.34", "needs-signin.example": "93.184.216.35", "late-auth.example": "93.184.216.36",
             "broken.example": "93.184.216.37", "redirector.example": "93.184.216.38", "rebind.example": "93.184.216.39",
             "nas.lan": "192.168.1.20", "mcp.attio.com": "93.184.216.40", "basic-auth.example": "93.184.216.41"}
    monkeypatch.setattr(guard, "_resolve", lambda host, port: [hosts[host]] if host in hosts else (_ for _ in ()).throw(guard.UrlRefused(f"cannot resolve {host}")))
    w.probe_gate = None

    def probe(target, **kw):
        if w.probe_gate is not None:
            w.probe_gate.wait(10)
        if "needs-signin" in target.host:
            return guard.ProbeResult(401, 'Bearer resource_metadata="https://needs-signin.example/.well-known/x"', "")
        if "basic-auth" in target.host:
            return guard.ProbeResult(401, 'Basic realm="x"', "")
        if "redirector" in target.host:
            return guard.ProbeResult(307, "", "http://169.254.169.254/latest/meta-data/")
        return guard.ProbeResult(405, "", "")
    monkeypatch.setattr(guard, "probe", probe)
    flows._flows.clear()
    backends.use(None)
    yield w
    for f in list(flows._flows.values()):
        if hasattr(f, "cancel_requested"):
            f.cancel_requested.set()
        if f.dashboard is not None:
            f.dashboard.mark_error("teardown", cancelled=True)
        if getattr(f, "thread", None) is not None:
            f.thread.join(5)
        else:
            f.worker_done.wait(5)
    backends.use(None)


def _settle(view, timeout=10):
    flows.get_flow(view["flow_id"]).worker_done.wait(timeout)
    return flows.get_flow(view["flow_id"]).view()


def _items():
    integ.invalidate_list_cache()
    return {i["id"]: i for i in integ.list_items()}


def _connect(origin=ORIGIN, item="int-mcp-attio"):
    return _run(flows.run_action(item, "connect", {"origin": origin}))


# ── detection ─────────────────────────────────────────────────────────────

def test_the_right_line_is_detected(world):
    b = backends.current()
    assert b.available and b.name == ("hermes-1.0" if world.line == "1.0" else "hermes-0.23")


def test_a_broken_line_is_reported_on_the_pane_not_hidden(world, monkeypatch):
    victim = "tools.connectors.mcp_oauth"
    monkeypatch.delattr(sys.modules[victim], "cancel_attempt")
    backends.use(None)
    b = backends.current()
    assert not b.available and "cancel_attempt" in b.reason
    row = _items()["int-other-flows"]
    assert row["worst"] == "WARN" and "unavailable on this Hermes version" in row["report"] and "cancel_attempt" in row["report"]
    assert flows.catalog() == []
    with pytest.raises(flows.FlowError) as ei:
        flows.start_add(flows.ADD_BY_URL, {"name": "x1", "url": "https://mcp.tickets.example/mcp"})
    assert ei.value.status == 501 and "cancel_attempt" in str(ei.value)
    with pytest.raises(flows.FlowError) as ei:
        _connect()
    assert ei.value.status == 501


# ── Connect ───────────────────────────────────────────────────────────────

def test_connect_signs_in_through_the_proxy_origin_and_loads_the_server(world):
    view = _connect()
    assert view["status"] == "waiting" and view["authorization_url"].startswith("https://idp.example/authorize")
    assert world.registrations == [f"{ORIGIN}/api/parley/integrations/oauth/callback/attio"]
    r = flows.deliver_callback("attio", code=_browser_code(world), state=_state(view), error=None)
    assert r["ok"] is True
    final = _settle(view)
    assert final["status"] == "done"
    assert "attio" in world.tokens and "attio" in world.live
    it = _items()["int-mcp-attio"]
    assert it["worst"] == "OK" and it["integration"]["connected"] is True and "lookup" in it["report"]


def test_callback_completes_only_the_waiting_flow_for_that_server_once(world, monkeypatch):
    view = _connect()
    st = _state(view)
    assert flows.deliver_callback("attio", code="x", state="forged", error=None)["status"] == "expired"
    assert flows.deliver_callback("linear", code="x", state=st, error=None)["status"] == "expired"   # wrong server
    assert flows.deliver_callback("attio", code=_browser_code(world), state=st, error=None)["ok"] is True
    assert _settle(view)["status"] == "done"
    assert flows.deliver_callback("attio", code=_browser_code(world), state=st, error=None)["ok"] is False   # replay
    # a callback after the short lifetime is refused even with the right state
    view = _connect()
    monkeypatch.setattr(flows, "CALLBACK_TTL_S", -1)
    assert flows.deliver_callback("attio", code=_browser_code(world), state=_state(view), error=None)["status"] == "expired"
    flows.cancel_flow(view["flow_id"])
    assert _settle(view)["status"] == "cancelled"


def test_provider_refusal_ends_the_flow_without_touching_the_old_grant(world):
    world.tokens["attio"] = {"access_token": "old-at", "refresh_token": "old-rt", "client_id": "c0"}
    view = _connect()
    r = flows.deliver_callback("attio", code=None, state=_state(view), error="access_denied<script>")
    assert r["ok"] is False and "<script>" not in r["message"]
    final = _settle(view)
    assert final["status"] == "error"
    assert world.tokens["attio"]["access_token"] == "old-at"        # rolled back


@pytest.mark.parametrize("origin,why", [
    ("http://agent.example.ts.net", "https"),
    ("https://agent.example.ts.net/evil/path", "not a valid origin"),
    ("javascript:alert(1)", "not a valid origin"),
    (None, "no Parley address"),
])
def test_connect_refuses_a_redirect_origin_that_is_not_a_bare_https_origin(world, origin, why):
    with pytest.raises(flows.FlowError, match=why):
        _connect(origin=origin)
    assert world.registrations == []


def test_loopback_http_origin_is_allowed(world):
    view = _connect(origin="http://127.0.0.1:3001")
    assert world.registrations == ["http://127.0.0.1:3001/api/parley/integrations/oauth/callback/attio"]
    flows.cancel_flow(view["flow_id"])
    _settle(view)


def test_moving_to_another_allowed_origin_re_registers(world):
    view = _connect()
    flows.deliver_callback("attio", code=_browser_code(world), state=_state(view), error=None)
    assert _settle(view)["status"] == "done"
    view = _connect(origin="https://parley.example.com")
    flows.deliver_callback("attio", code=_browser_code(world), state=_state(view), error=None)
    assert _settle(view)["status"] == "done"
    assert world.registrations == [f"{ORIGIN}/api/parley/integrations/oauth/callback/attio",
                                   "https://parley.example.com/api/parley/integrations/oauth/callback/attio"]


def test_a_non_https_authorization_page_is_never_handed_to_the_browser(world):
    world.publish_url = "javascript:alert(document.domain)//?client_id={cid}&redirect_uri={ru}&state={state}"
    view = _connect()
    assert view["status"] in ("error", "cancelled") and "authorization_url" not in view
    final = _settle(view)
    assert "authorization_url" not in final and "attio" not in world.tokens


def test_a_saved_server_that_breaks_the_address_policy_is_shown_not_rewritten(world):
    """Saved before the policy (or by hand): shown as "address not allowed", only
    Remove offered, Test refuses, nothing rewritten or deleted."""
    world.servers["meta"] = {"url": "http://169.254.169.254/latest/", "auth": "oauth"}
    world.servers["oldhttp"] = {"url": "http://mcp.tickets.example/mcp", "auth": "oauth"}
    items = _items()
    for key in ("int-mcp-meta", "int-mcp-oldhttp"):
        row = items[key]
        assert row["worst"] == "WARN" and "address not allowed: use https or an IP address" in row["report"]
        assert [a["id"] for a in row["integration"]["actions"]] == ["remove"] and row["can_run"] is False
        with pytest.raises(flows.FlowError):
            _connect(item=key)
        with pytest.raises(ValueError, match="address not allowed"):
            integ.run_item(key)
    assert world.servers["oldhttp"] == {"url": "http://mcp.tickets.example/mcp", "auth": "oauth"}
    assert world.registrations == []


def test_connect_rechecks_the_address_with_dns(world, monkeypatch):
    world.servers["attio"] = {"url": "https://mcp.attio.com/mcp", "auth": "oauth"}
    monkeypatch.setattr(guard, "_resolve", lambda host, port: ["169.254.169.254"])     # the name now points at metadata
    with pytest.raises(flows.FlowError, match="not allowed"):
        _connect()
    assert world.registrations == []


def test_a_stuck_start_is_cancelled_and_frees_the_server(world):
    world.never_publish = True

    async def quick(self, timeout=30.0):
        raise TimeoutError("Timed out waiting for MCP authorization URL")
    orig = fake.DashboardOAuthFlow.wait_for_authorization_url
    fake.DashboardOAuthFlow.wait_for_authorization_url = quick
    try:
        view = _connect()
    finally:
        fake.DashboardOAuthFlow.wait_for_authorization_url = orig
    assert view["status"] in ("error", "cancelled")
    assert flows.get_flow(view["flow_id"]).dashboard.cancelled is True     # hermes' cancel, not a bare mark_error
    _settle(view)
    world.never_publish = False
    view = _connect()                       # the server is free again
    flows.cancel_flow(view["flow_id"])
    _settle(view)


def test_cancel_after_commit_keeps_the_sign_in(world):
    view = _connect()
    flows.deliver_callback("attio", code=_browser_code(world), state=_state(view), error=None)
    flows.get_flow(view["flow_id"]).dashboard._done.wait(5)
    flows.cancel_flow(view["flow_id"])
    assert _settle(view)["status"] == "done" and "attio" in world.tokens


# ── races ─────────────────────────────────────────────────────────────────

def test_remove_during_a_sign_in_wins_and_stays_removed(world):
    world.tokens["attio"] = {"access_token": "old-at", "refresh_token": "old-rt", "client_id": "c0"}
    view = _connect()
    st = _state(view)
    out = _run(flows.run_action("int-mcp-attio", "remove", {}))
    assert out["status"] == "done"
    # the late browser redirect finds nothing to complete
    assert flows.deliver_callback("attio", code=_browser_code(world), state=st, error=None)["ok"] is False
    assert flows.get_flow(view["flow_id"]).view()["status"] == "cancelled"
    assert "attio" not in world.servers and "attio" not in world.tokens and "attio" not in world.live
    assert integ.cache().get("int-mcp-attio") is None
    assert "int-mcp-attio" not in _items()


def test_remove_during_an_add_waits_for_it_and_nothing_comes_back(world):
    world.probe_gate = threading.Event()
    view = flows.start_add(flows.ADD_BY_URL, {"name": "tickets", "url": "https://mcp.tickets.example/mcp"})
    threading.Timer(0.3, world.probe_gate.set).start()
    # the row does not exist yet, so remove it the way the pane can't — directly
    with pytest.raises(flows.FlowError) as ei:
        flows._remove_mcp("tickets", "int-mcp-tickets")
    assert ei.value.status == 404                  # the add was cancelled before it saved anything
    final = _settle(view)
    assert final["status"] == "cancelled"
    assert "tickets" not in world.servers and "tickets" not in world.live


def test_cancelled_add_is_really_stopped(world):
    world.probe_gate = threading.Event()
    view = flows.start_add(flows.ADD_BY_URL, {"name": "tickets", "url": "https://mcp.tickets.example/mcp"})
    r = flows.cancel_flow(view["flow_id"])
    assert r["status"] == "waiting"                # still unwinding: no second flow may start yet
    with pytest.raises(flows.FlowError) as ei:
        flows.start_add(flows.ADD_BY_URL, {"name": "tickets", "url": "https://mcp.tickets.example/mcp"})
    assert ei.value.status == 409
    world.probe_gate.set()
    assert _settle(view)["status"] == "cancelled"
    assert "tickets" not in world.servers


def test_flow_slots_cannot_be_exhausted_for_ever(world):
    world.probe_gate = threading.Event()
    views = [flows.start_add(flows.ADD_BY_URL, {"name": f"s{i}", "url": "https://mcp.tickets.example/mcp"}) for i in range(flows.MAX_LIVE_FLOWS)]
    with pytest.raises(flows.FlowError) as ei:
        flows.start_add(flows.ADD_BY_URL, {"name": "one-more", "url": "https://mcp.tickets.example/mcp"})
    assert ei.value.status == 429
    world.probe_gate.set()
    for v in views:
        _settle(v)
    flows.start_add(flows.ADD_BY_URL, {"name": "one-more", "url": "https://mcp.tickets.example/mcp"})


def test_the_probe_has_a_wall_clock_deadline():
    """A server that drips one header byte at a time cannot hold the worker."""
    import socket as s_
    srv = s_.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    stop = threading.Event()

    def drip():
        c, _ = srv.accept()
        c.recv(65536)
        c.sendall(b"HTTP/1.1 200 OK\r\n")
        while not stop.is_set():
            try:
                c.sendall(b"X")
            except OSError:
                return
            time.sleep(0.2)
    threading.Thread(target=drip, daemon=True).start()
    t = guard.check(f"http://127.0.0.1:{srv.getsockname()[1]}/mcp")
    t0 = time.monotonic()
    res = guard.probe(t, deadline_s=1.0)
    stop.set()
    assert res.status == 0 and time.monotonic() - t0 < 3


# ── Add by URL ────────────────────────────────────────────────────────────

def test_add_by_url_plain_server_is_saved_and_loaded(world):
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "Tickets", "url": "https://mcp.tickets.example/mcp"}))
    assert final["status"] == "done" and "2 tool(s)" in final["message"]
    assert world.servers["tickets"] == {"url": "https://mcp.tickets.example/mcp"} and "tickets" in world.live
    it = _items()["int-mcp-tickets"]
    assert it["worst"] == "OK" and [a["id"] for a in it["integration"]["actions"]] == ["connect", "remove"]


def test_add_by_url_reports_a_server_the_agent_did_not_load(world):
    if world.line == "0.23":
        pytest.skip("0.23 has no registration report")
    world.plain_registered = False
    sys.modules["tools.connectors.mcp_ops"].reconcile_and_register_server = lambda name: False
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "tickets", "url": "https://mcp.tickets.example/mcp"}))
    assert final["status"] == "done" and "not loaded it yet" in final["message"]
    assert _items()["int-mcp-tickets"]["worst"] == "WARN"


def test_add_by_url_server_that_asks_for_signin_is_saved_as_oauth(world):
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "crm", "url": "https://needs-signin.example/mcp"}))
    assert final["status"] == "done" and "press Connect" in final["message"]
    assert world.servers["crm"] == {"url": "https://needs-signin.example/mcp", "auth": "oauth"}
    it = _items()["int-mcp-crm"]
    assert it["worst"] == "WARN" and it["integration"]["connected"] is False
    assert it["integration"]["actions"][0] == {"id": "connect", "label": "Connect", "flow": "oauth"}


def test_add_by_url_failure_does_not_echo_the_servers_words(world):
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "nope", "url": "https://broken.example/mcp"}))
    assert final["status"] == "error" and "did not answer as an MCP server" in final["error"]
    assert "10.1.2.3" not in final["error"] and "nope" not in world.servers


def test_add_by_url_refuses_a_redirecting_server(world):
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "redir", "url": "https://redirector.example/mcp"}))
    assert final["status"] == "error" and "redirect" in final["error"] and "redir" not in world.servers


@pytest.mark.parametrize("url,ok", [
    ("http://169.254.169.254/latest/meta-data/", False),
    ("https://169.254.169.254/", False),
    ("http://[fe80::1]/mcp", False),
    ("http://[::ffff:169.254.169.254]/", False),
    ("https://metadata.google.internal/", False),
    ("http://mcp.tickets.example/mcp", False),      # public name over plain http
    ("http://93.184.216.34/mcp", False),
    ("https://user:pw@mcp.tickets.example/mcp", False),
    ("ftp://mcp.tickets.example/", False),
    ("http://nas.lan:8080/mcp", False),             # a NAME over plain http: never (DNS could point it anywhere)
    ("https://nas.lan:8443/mcp", True),             # …over https it may resolve to a private address
    ("http://192.168.1.20:8080/mcp", True),         # private IP literal over http: a local MCP server
    ("http://[fd00:ec2::254]/latest/meta-data/", False),
    ("http://100.100.100.200/latest/meta-data/", False),
    ("https://[fec0::1]/mcp", False),
    ("http://[::1%25eth0]:8080/mcp", False),
    ("http://127.0.0.1:0/mcp", False),
    ("https://2852039166/", False),
    ("https://0xa9fea9fe/", False),
    ("https://0251.0376.0251.0376/", False),
    ("https://rebind.example/mcp", True),           # https name: allowed, it is re-checked at every use
    ("http://127.0.0.1:9000/mcp", True),
    ("http://localhost:9000/mcp", True),
    ("http://100.64.3.4/mcp", True),
    ("https://mcp.tickets.example/mcp", True),
])
def test_add_by_url_address_policy(world, url, ok):
    if ok:
        flows.start_add(flows.ADD_BY_URL, {"name": "srv", "url": url})
    else:
        with pytest.raises(flows.FlowError) as ei:
            flows.start_add(flows.ADD_BY_URL, {"name": "srv", "url": url})
        assert ei.value.status == 400


@pytest.mark.parametrize("env,status,msg", [
    ({"name": "Bad Name", "url": "https://mcp.tickets.example"}, 400, "name"),
    ({"name": "x" * 25, "url": "https://mcp.tickets.example"}, 400, "name"),
    ({"name": "ok", "url": "https://mcp.tickets.example", "TOKEN": "s"}, 400, "does not declare"),
    ({"name": "attio", "url": "https://mcp.tickets.example"}, 409, "already configured"),
])
def test_add_by_url_validates(world, env, status, msg):
    with pytest.raises(flows.FlowError, match=msg) as ei:
        flows.start_add(flows.ADD_BY_URL, env)
    assert ei.value.status == status


# ── Remove ────────────────────────────────────────────────────────────────

def test_remove_deletes_config_tokens_live_and_cached_result(world):
    world.tokens["attio"] = {"access_token": "a", "refresh_token": "r", "client_id": "c"}
    world.live.add("attio")
    integ.cache().put("int-mcp-attio", "OK", "connected · 1 tool(s)")
    out = _run(flows.run_action("int-mcp-attio", "remove", {}))
    assert out == {"flow_id": None, "kind": "confirm", "status": "done", "message": "'attio' removed."}
    assert "attio" not in world.servers and "attio" not in world.tokens and "attio" not in world.live
    assert integ.cache().get("int-mcp-attio") is None and "int-mcp-attio" not in _items()


def test_remove_says_so_when_the_sign_in_could_not_be_deleted(world):
    world.tokens["attio"] = {"access_token": "a", "refresh_token": "r", "client_id": "c"}
    world.token_cleanup_fails = True
    out = _run(flows.run_action("int-mcp-attio", "remove", {}))
    assert out["status"] == "error" and "still on disk" in out["error"]
    assert "attio" not in world.servers


# ── ids, tokens, secrets ──────────────────────────────────────────────────

def test_names_that_fold_alike_get_distinct_rows_and_connect_the_right_server(world):
    world.servers["my.crm"] = {"url": "https://mcp.attio.com/mcp", "auth": "oauth"}
    world.servers["my-crm"] = {"url": "https://mcp.attio.com/mcp", "auth": "oauth"}
    world.servers["MyCRM"] = {"url": "https://mcp.attio.com/mcp", "auth": "oauth"}
    items = _items()
    ids = {i["integration"]["provider"]: iid for iid, i in items.items() if i["integration"]["kind"] == "mcp"}
    assert len({ids["my.crm"], ids["my-crm"], ids["MyCRM"]}) == 3 and all(len(x) <= 32 for x in ids.values())
    view = _connect(item=ids["MyCRM"])
    assert flows.get_flow(view["flow_id"]).server == "MyCRM"
    flows.cancel_flow(view["flow_id"])
    _settle(view)


def test_unsafe_config_keys_are_not_managed(world):
    world.servers["../auth"] = {"url": "https://mcp.attio.com/mcp", "auth": "oauth"}
    row = next(i for i in _items().values() if i["integration"].get("provider") == "../auth")
    assert "actions" not in row["integration"] and row["integration"]["connected"] is False
    with pytest.raises(flows.FlowError):
        flows._remove_mcp("../auth", row["id"])


def test_token_presence_comes_from_hermes_storage_not_a_file(world):
    (integ.hermes_home() / "mcp-tokens" / "attio.json").write_text("{}")
    assert _items()["int-mcp-attio"]["integration"]["connected"] is False
    world.tokens["attio"] = {"access_token": "a"}
    assert _items()["int-mcp-attio"]["integration"]["connected"] is True


def test_no_token_code_or_verifier_reaches_a_flow_document_or_log(world, caplog):
    caplog.set_level(logging.DEBUG)
    docs = []
    view = _connect()
    docs.append(view)
    flows.deliver_callback("attio", code=_browser_code(world), state=_state(view), error=None)
    docs.append(_settle(view))
    docs.append(_settle(flows.start_add(flows.ADD_BY_URL, {"name": "nope", "url": "https://broken.example/mcp"})))
    docs.append(_items())
    blob = json.dumps(docs) + "\n".join(r.getMessage() for r in caplog.records)
    blob += (integ._state_dir() / "integrations.json").read_text() if (integ._state_dir() / "integrations.json").exists() else ""
    leaked = [s for s in world.secrets_seen if s in blob]
    assert world.secrets_seen and not leaked


def test_redact_strips_credentials_from_free_text():
    t = guard.redact('POST https://idp/token?code=abc123&state=s failed: {"access_token": "at-1", "client_secret": "cs"} Bearer abcdefghij')
    for s in ("abc123", "at-1", "\"cs\"", "abcdefghij"):
        assert s not in t


def test_mcp_urls_are_shown_without_query_or_credentials(world):
    world.servers["q"] = {"url": "https://mcp.tickets.example/mcp?api_key=SECRET123"}
    assert "SECRET123" not in _items()["int-mcp-q"]["report"]


def test_catalog_secrets_are_written_only_after_the_flow_is_accepted(home, monkeypatch):
    saved = {}
    cfg = sys.modules["hermes_cli.config"]
    cfg.save_env_value = lambda k, v: saved.__setitem__(k, v)
    cfg.validate_env_var_name_for_write = lambda k: None
    D = types.SimpleNamespace
    entry = D(name="asana", description="", source="", auth=D(type="oauth", env=[D(name="ASANA_SECRET", prompt="", secret=True, required=True)]),
              transport=D(type="http"), install=None)
    gate = threading.Event()

    class B(backends.LegacyHermes):
        def catalog_entry(self, name): return entry
        def install_catalog(self, e, env): gate.wait(5)
    backends.use(B())
    flows._flows.clear()
    try:
        v = flows.start_add("asana", {"ASANA_SECRET": "s1"})
        with pytest.raises(flows.FlowError) as ei:
            flows.start_add("asana", {"ASANA_SECRET": "s2"})
        assert ei.value.status == 409 and saved.get("ASANA_SECRET") != "s2"
        gate.set()
        assert _settle(v)["status"] == "done" and saved == {"ASANA_SECRET": "s1"}
    finally:
        backends.use(None)


def test_routes_add_by_url_and_remove(world):
    class _A:
        def _check_http_auth(self, r): return True

    class _R:
        def __init__(self, match=None, body=None):
            self.match_info, self.query, self._b = match or {}, {}, body
        async def json(self): return self._b
    r = _run(hr.handle_catalog(_A(), _R()))
    assert json.loads(r.text)["data"][0]["provider"] == flows.ADD_BY_URL
    r = _run(hr.handle_catalog_add(_A(), _R({"provider": flows.ADD_BY_URL}, {"env": {"name": "docs", "url": "https://mcp.tickets.example/mcp"}})))
    assert r.status == 202
    assert _settle(json.loads(r.text))["status"] == "done"
    r = _run(hr.handle_item_action(_A(), _R({"check_id": "int-mcp-docs", "action": "remove"}, {})))
    assert r.status == 200 and json.loads(r.text)["status"] == "done"


# ── second review (N1–N13 and the remaining parts) ────────────────────────

def test_connect_and_remove_cannot_interleave(world, monkeypatch):
    """N2 + NEW-7: Connect's DNS runs OUTSIDE the server's lock, so a Remove
    arriving meanwhile does not wait on it; Connect then re-reads the config
    under the lock, finds the server gone and answers 404 — nothing comes back."""
    dns_entered, dns_go = threading.Event(), threading.Event()
    real = guard._resolve

    def slow(host, port):
        dns_entered.set()
        dns_go.wait(5)
        return real(host, port)
    monkeypatch.setattr(guard, "_resolve", slow)
    out: dict = {}

    def connect():
        try:
            out["connect"] = _connect()
        except flows.FlowError as e:
            out["connect_status"] = e.status
    t1 = threading.Thread(target=connect)
    t1.start()
    assert dns_entered.wait(5)
    t0 = time.monotonic()
    out["remove"] = flows._remove_mcp("attio", "int-mcp-attio")
    assert time.monotonic() - t0 < 2                # did not wait for the stalled DNS
    dns_go.set()
    t1.join(5)
    assert out["remove"]["status"] == "done" and out.get("connect_status") == 404
    assert "attio" not in world.servers and "attio" not in world.tokens and "attio" not in world.live
    assert world.registrations == []


def test_an_address_changed_during_connects_dns_is_refused(world, monkeypatch):
    dns_entered, dns_go = threading.Event(), threading.Event()
    real = guard._resolve

    def slow(host, port):
        dns_entered.set()
        dns_go.wait(5)
        return real(host, port)
    monkeypatch.setattr(guard, "_resolve", slow)
    res: dict = {}

    def connect():
        try:
            _connect()
        except flows.FlowError as e:
            res["status"] = e.status
    t = threading.Thread(target=connect)
    t.start()
    assert dns_entered.wait(5)
    world.servers["attio"] = {"url": "https://mcp.tickets.example/mcp", "auth": "oauth"}
    dns_go.set()
    t.join(5)
    assert res.get("status") == 409 and world.registrations == []


def test_remove_first_then_connect_finds_nothing(world, monkeypatch):
    """N2, other order: a Connect that starts while Remove holds the lock reads the
    config only after the removal, and answers 404."""
    gate = threading.Event()
    b = backends.current()
    real_remove = b.remove_server

    def slow_remove(name):
        gate.wait(5)
        real_remove(name)
    monkeypatch.setattr(b, "remove_server", slow_remove)
    t = threading.Thread(target=lambda: flows._remove_mcp("attio", "int-mcp-attio"))
    t.start()
    time.sleep(0.2)
    res: dict = {}

    def connect():
        try:
            _connect()
        except flows.FlowError as e:
            res["status"] = e.status
    t2 = threading.Thread(target=connect)
    t2.start()
    time.sleep(0.2)
    gate.set()
    t.join(10); t2.join(10)
    assert res.get("status") == 404 and world.registrations == []


def test_a_failed_start_does_not_leak_the_flow_slot(world, monkeypatch):
    """N4: prepare_oauth raising → a clean 500 and the server is free again."""
    b = backends.current()

    def boom(dflow, server):
        raise RuntimeError("attempt table gone")
    with monkeypatch.context() as m:
        m.setattr(b, "prepare_oauth", boom)
        with pytest.raises(flows.FlowError) as ei:
            _connect()
    assert ei.value.status == 500
    assert not [f for f in flows._flows.values() if not f.worker_done.is_set()]
    view = _connect()
    assert view["status"] == "waiting"
    flows.cancel_flow(view["flow_id"])
    _settle(view)


def test_refusals_are_errors_with_their_reason_not_cancellations(world):
    """N7: a non-https sign-in page or a start timeout ends the flow as an ERROR."""
    world.publish_url = "javascript:alert(document.domain)//?client_id={cid}&redirect_uri={ru}&state={state}"
    view = _connect()
    assert view["status"] == "error" and "https" in view["error"]
    final = _settle(view)
    assert final["status"] == "error" and "https" in final["error"] and "authorization_url" not in final


def test_a_stuck_start_reports_an_error(world):
    world.never_publish = True

    async def quick(self, timeout=30.0):
        raise TimeoutError("Timed out waiting for MCP authorization URL")
    orig = fake.DashboardOAuthFlow.wait_for_authorization_url
    fake.DashboardOAuthFlow.wait_for_authorization_url = quick
    try:
        view = _connect()
    finally:
        fake.DashboardOAuthFlow.wait_for_authorization_url = orig
    assert view["status"] == "error" and "in time" in view["error"]
    _settle(view)


def test_a_callback_without_code_or_error_is_refused_and_the_flow_keeps_waiting(world):
    """N9."""
    view = _connect()
    st = _state(view)
    r = flows.deliver_callback("attio", code=None, state=st, error=None)
    assert r["ok"] is False
    assert flows.get_flow(view["flow_id"]).view()["status"] == "waiting"
    assert flows.deliver_callback("attio", code=_browser_code(world), state=st, error=None)["ok"] is True
    assert _settle(view)["status"] == "done"


def test_oauth_servers_without_a_bearer_challenge_are_still_saved_for_sign_in(world):
    """N6.1: hermes says auth_required and the server named no other scheme
    (no challenge on POST, or an SSE server answering 405) → saved as oauth."""
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "late", "url": "https://late-auth.example/mcp"}))
    assert final["status"] == "done" and "press Connect" in final["message"]
    assert world.servers["late"] == {"url": "https://late-auth.example/mcp", "auth": "oauth"}


def test_a_basic_auth_server_is_not_saved_as_oauth(world):
    final = _settle(flows.start_add(flows.ADD_BY_URL, {"name": "basic", "url": "https://basic-auth.example/mcp"}))
    assert final["status"] == "error" and "basic" not in world.servers


def test_cancel_during_hermes_save_rolls_back(world):
    """N8 / 4(c): a cancel arriving while hermes is already probing + saving is
    honoured afterwards: what was saved is removed again."""
    world.save_gate = threading.Event()
    view = flows.start_add(flows.ADD_BY_URL, {"name": "tickets", "url": "https://mcp.tickets.example/mcp"})
    time.sleep(0.3)                                 # past Parley's own probe, inside hermes' probe
    flows.cancel_flow(view["flow_id"])
    world.save_gate.set()
    final = _settle(view)
    assert final["status"] == "cancelled"
    assert "tickets" not in world.servers and "tickets" not in world.live
    assert "int-mcp-tickets" not in _items()


def test_a_signed_in_server_whose_tool_listing_failed_shows_warn(world):
    world.discovery_error = "tools/list timed out"
    view = _connect()
    flows.deliver_callback("attio", code=_browser_code(world), state=_state(view), error=None)
    assert _settle(view)["status"] == "done"
    it = _items()["int-mcp-attio"]
    assert it["worst"] == "WARN" and "tool discovery failed" in it["report"]


def test_an_attempt_from_another_surface_is_superseded_and_its_backup_inherited(world):
    """11: hermes' own agent tool may hold an attempt for the same server."""
    mo = sys.modules["tools.connectors.mcp_oauth"]
    older = fake.DashboardOAuthFlow(flow_id="o", server_name="attio", hermes_home=str(integ.hermes_home()), redirect_uri="x")
    older.backup = {"attio.json": b"old"}
    mo._ACTIVE[(str(integ.hermes_home()), "attio")] = older
    view = _connect()
    dflow = flows.get_flow(view["flow_id"]).dashboard
    assert older.cancelled is True and dflow.inherited_backup == {"attio.json": b"old"}
    flows.cancel_flow(view["flow_id"])
    _settle(view)


def test_legacy_reconnect_does_not_re_register_a_live_server(world):
    if world.line != "0.23":
        pytest.skip("0.23 behaviour")
    world.tokens["attio"] = {"access_token": "a"}
    world.live.add("attio")
    view = _connect()
    flows.deliver_callback("attio", code=_browser_code(world), state=_state(view), error=None)
    assert _settle(view)["status"] == "done"
    assert world.registers == []


def test_an_old_0_23_bridge_that_requires_profile_still_constructs(world):
    import dataclasses

    @dataclasses.dataclass
    class Old(fake.DashboardOAuthFlow):
        profile: object = dataclasses.field(kw_only=True)  # required, as in pre-2026-11 0.23 builds
    b = backends.LegacyHermes()
    mod = types.ModuleType("tools.mcp_dashboard_oauth")
    mod.DashboardOAuthFlow, mod.exception_message = Old, fake.exception_message
    sys.modules["tools.mcp_dashboard_oauth"] = mod
    try:
        d = b.new_oauth_flow(flow_id="f", server="s", home="/h", redirect_uri="https://x/cb")
        assert d.profile is None
    finally:
        del sys.modules["tools.mcp_dashboard_oauth"]


def test_unsafe_names_never_reach_hermes_token_storage(world, monkeypatch):
    seen = []
    b = backends.current()
    mod = "tools.mcp.auth.storage" if world.line == "1.0" else "tools.mcp_oauth"
    monkeypatch.setattr(sys.modules[mod], "HermesTokenStorage",
                        lambda name, **kw: seen.append(name) or types.SimpleNamespace(has_cached_tokens=lambda: False))
    world.servers["../auth"] = {"url": "https://mcp.attio.com/mcp", "auth": "oauth"}
    _items()
    assert "../auth" not in seen and b.tokens_present("../auth") is False
    with pytest.raises(ValueError):
        integ.run_item(next(i for i in _items().values() if i["integration"].get("provider") == "../auth")["id"])


def test_test_failures_are_redacted(world):
    sys.modules["hermes_cli.mcp_config"]._probe_single_server = lambda *a, **k: (_ for _ in ()).throw(
        RuntimeError("401 at https://mcp.attio.com/mcp?api_key=SECRET1 body {'access_token': 'SECRET2'}"))
    rep = integ.run_item("int-mcp-attio")["report"]
    assert "SECRET1" not in rep and "SECRET2" not in rep


def test_server_errors_do_not_echo_exception_text(world, monkeypatch, caplog):
    async def boom(*a, **k):
        raise RuntimeError("upstream said access_token=SECRET3")
    monkeypatch.setattr(flows, "run_action", boom)

    class _A:
        def _check_http_auth(self, r): return True

    class _R:
        match_info, query = {"check_id": "int-mcp-attio", "action": "connect"}, {}
        async def json(self): return {}
    r = _run(hr.handle_item_action(_A(), _R()))
    assert r.status == 500 and "SECRET3" not in r.text
    assert "SECRET3" not in "\n".join(x.getMessage() for x in caplog.records)


def test_ids_that_change_carry_their_last_result_over(world):
    """N11: ids changed only for folded/truncated names; their cached result moves."""
    world.servers["MyCRM"] = {"url": "https://mcp.attio.com/mcp", "auth": "oauth"}
    old = integ.legacy_item_id("mcp", "MyCRM")
    integ.cache().put(old, "OK", "connected · 3 tool(s)")
    row = next(i for i in _items().values() if i["integration"].get("provider") == "MyCRM")
    assert row["id"] != old and row["worst"] == "OK" and "3 tool(s)" in row["report"]
    assert _items()["int-mcp-attio"]["id"] == integ.legacy_item_id("mcp", "attio") == "int-mcp-attio"


# ── third review ──────────────────────────────────────────────────────────

def test_a_policy_verdict_wins_over_a_stale_cached_ok(world):
    """NEW-6: an upgraded server now outside the policy must not show its old OK."""
    world.servers["nas"] = {"url": "http://nas.lan/mcp"}
    integ.cache().put("int-mcp-nas", "OK", "connected · 5 tool(s)")
    row = _items()["int-mcp-nas"]
    assert row["worst"] == "WARN" and "address not allowed" in row["report"] and "5 tool(s)" not in row["report"]
    assert "_policy" not in row
    row = _items()["int-mcp-nas"]                  # the memoised list too
    assert row["worst"] == "WARN" and "_policy" not in row


def test_cancel_while_waiting_for_the_sign_in_page_is_a_cancel(world):
    """NEW-8: Cancel/Remove during the wait for the sign-in page ends as cancelled."""
    world.never_publish = True
    out: dict = {}
    t = threading.Thread(target=lambda: out.__setitem__("view", _connect()))
    t.start()
    deadline = time.monotonic() + 5
    while not flows._flows and time.monotonic() < deadline:
        time.sleep(0.02)
    fid = next(iter(flows._flows))
    flows.cancel_flow(fid)
    t.join(10)
    assert out["view"]["status"] == "cancelled" and "cancel" in out["view"].get("error", "cancel").lower()
    assert "sign-in page" not in out["view"].get("error", "")       # not reported as a refusal
    _settle(out["view"])
    world.never_publish = False


def test_a_done_flow_never_carries_an_error(world):
    view = _connect()
    flows.deliver_callback("attio", code=_browser_code(world), state=_state(view), error=None)
    f = flows.get_flow(view["flow_id"])
    f.worker_done.wait(5)
    f.refusal = "late refusal that must not show"
    final = f.view()
    assert final["status"] == "done" and "error" not in final
