"""Connect / add / remove flows for Settings › Integrations.

Parley renders what it is told; everything that knows what an OAuth flow,
a catalog entry or an MCP server is lives here, on top of hermes' own
machinery. Which hermes modules that machinery is depends on the hermes
line; this file never names one — ``parley_integration_backends`` holds one
adapter per line (0.23.x, 1.0.x) behind a small seam.

- **OAuth (browser)** for remote MCP servers (``auth: oauth``, incl. dynamic
  client registration): hermes' dashboard callback bridge
  (``DashboardOAuthFlow``) — the SDK does discovery, DCR, PKCE and the token
  exchange and keeps tokens in ``$HERMES_HOME/mcp-tokens``; we only move the
  browser callback from a loopback listener to the Parley proxy
  (``<origin>/api/parley/integrations/oauth/callback/<server>`` → proxy →
  ``GET /v1/health/oauth/callback/<server>`` here). Each Parley client passes
  the origin it reached the proxy on, so every tenant and device gets a
  redirect URI the browser can actually follow — the browser may be on a
  different machine from the agent. A finished sign-in is loaded into the
  running gateway (no restart).
- **Add** — the generic "remote MCP server by URL" entry (every hermes) plus
  hermes' curated MCP catalog where the build still has one (0.23.x). Adding
  by URL probes without a sign-in: a server that answers is saved and
  loaded; one that asks for a sign-in is saved as ``auth: oauth`` and the
  row offers Connect.
- **Remove** — any configured MCP server: config entry, saved sign-in and
  the live connection.

A Flow is a small dict Parley polls::

    {"flow_id", "item_id", "kind": "oauth"|"install", "status":
     "starting"|"waiting"|"done"|"error"|"cancelled",
     "authorization_url"?, "error"?, "message"?, "created_at", "updated_at"}

Device-code OAuth (``hermes mcp login --flow device``) is CLI-bound in
hermes and is NOT wired here.
"""
from __future__ import annotations

import asyncio
import logging
import re
import secrets
import threading
import time
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

from . import parley_integration_backends as backends
from . import parley_integrations as integ

logger = logging.getLogger(__name__)

FLOW_TTL_S = 30 * 60
MAX_LIVE_FLOWS = 8
_ORIGIN_RE = re.compile(r"^https?://[A-Za-z0-9.\-_\[\]:]+$")
_PROVIDER_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
# int-mcp-<name> must stay ≤ 32 chars (health-id charset), so names ≤ 24.
_SERVER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,23}$")

# The generic Add entry: any remote MCP server, by URL.
ADD_BY_URL = "mcp-by-url"


class FlowError(ValueError):
    """Client-facing failure → HTTP 4xx (status attribute)."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _now() -> float:
    return time.time()


def backend() -> backends.Backend:
    return backends.current()


class Flow:
    def __init__(self, kind: str, item_id: str, server: str = ""):
        self.flow_id = secrets.token_urlsafe(18)
        self.kind = kind
        self.item_id = item_id
        self.server = server
        self.status = "starting"
        self.authorization_url: Optional[str] = None
        self.error: Optional[str] = None
        self.message: str = ""
        self.created_at = _now()
        self.updated_at = self.created_at
        self.dashboard: Any = None          # hermes' DashboardOAuthFlow for oauth flows
        self.worker_done = threading.Event()

    def view(self) -> Dict[str, Any]:
        if self.dashboard is not None:
            snap = self.dashboard.snapshot()
            self.authorization_url = snap.get("authorization_url")
            ds = snap.get("status")
            if getattr(self.dashboard, "cancelled", False) and ds != "approved":
                self.status = "cancelled"
            elif ds == "authorization_required":
                self.status = "waiting"
            elif ds == "approved":
                # Done once the live reload has run too (the item's tools are usable).
                self.status = "done" if self.worker_done.is_set() else "waiting"
            elif ds == "error":
                self.status = "error"
            else:
                self.status = "starting"
            self.error = snap.get("error")
        out = {
            "flow_id": self.flow_id, "item_id": self.item_id, "kind": self.kind, "status": self.status,
            "created_at": self.created_at, "updated_at": self.updated_at,
        }
        if self.authorization_url:
            out["authorization_url"] = self.authorization_url
        if self.error:
            out["error"] = self.error
        if self.message:
            out["message"] = self.message
        return out

    def finish(self, status: str, *, error: str = "", message: str = "") -> None:
        self.status, self.error, self.message = status, (error or None), message
        self.updated_at = _now()
        self.worker_done.set()


_flows: Dict[str, Flow] = {}
_lock = threading.Lock()


def _gc() -> None:
    cutoff = _now() - FLOW_TTL_S
    with _lock:
        for fid in [f for f, fl in _flows.items() if fl.created_at < cutoff]:
            _flows.pop(fid, None)


def get_flow(flow_id: str) -> Optional[Flow]:
    _gc()
    return _flows.get(flow_id)


def _register(flow: Flow) -> None:
    with _lock:
        live = [f for f in _flows.values() if not f.worker_done.is_set()]
        if len(live) >= MAX_LIVE_FLOWS:
            raise FlowError("too many integration flows in progress", 429)
        if flow.server and any(f.server == flow.server for f in live):
            raise FlowError(f"a flow for '{flow.server}' is already in progress", 409)
        _flows[flow.flow_id] = flow


def cancel_flow(flow_id: str) -> Dict[str, Any]:
    flow = get_flow(flow_id)
    if flow is None:
        return {"ok": True, "status": "expired"}
    if flow.dashboard is not None:
        backend().cancel_oauth(flow.dashboard)
    elif not flow.worker_done.is_set():
        flow.finish("cancelled", error="Cancelled by user")
    return {"ok": True, "status": flow.view()["status"]}


# ── redirect origin ──────────────────────────────────────────────────────

def public_origin(requested: Optional[str]) -> str:
    """The origin the user's browser can reach the proxy on. The client
    sends the one it is using; PARLEY_PUBLIC_ORIGIN / PARLEY_PROXY_ORIGIN
    are the fallbacks (loopback origins only work on the box itself)."""
    for cand in (requested, integ._env("PARLEY_PUBLIC_ORIGIN"), integ._env("PARLEY_PROXY_ORIGIN")):
        c = (cand or "").strip().rstrip("/")
        if c and _ORIGIN_RE.match(c) and urlparse(c).netloc:
            return c
    return "http://127.0.0.1:3001"


def redirect_uri(server: str, requested_origin: Optional[str]) -> str:
    from urllib.parse import quote
    return f"{public_origin(requested_origin)}/api/parley/integrations/oauth/callback/{quote(server, safe='')}"


# ── OAuth (browser) ──────────────────────────────────────────────────────

def _mcp_servers() -> Dict[str, Any]:
    servers = integ._load_config().get("mcp_servers") or {}
    return servers if isinstance(servers, dict) else {}


def _mcp_server_cfg(name: str) -> Dict[str, Any]:
    cfg = _mcp_servers().get(name)
    if not isinstance(cfg, dict):
        raise FlowError(f"MCP server '{name}' is not configured", 404)
    return dict(cfg)


def _tools_report(tools: List[Any]) -> str:
    names = [str((t.get("name") if isinstance(t, dict) else t[0]) or "") for t in tools]
    report = f"connected · {len(names)} tool(s)\n" + "\n".join(f"OK   {n}" for n in names[:40])
    if len(names) > 40:
        report += f"\n… and {len(names) - 40} more"
    return report


def _run_oauth_worker(flow: Flow, cfg: Dict[str, Any]) -> None:
    """Thread body: hermes' sign-in (via the backend), then load the server
    into the running gateway, then record the outcome on the item."""
    dflow = flow.dashboard
    name = flow.server
    b = backend()
    worst, report = "FAIL", ""
    try:
        b.run_oauth(dflow, name, cfg)
        snap = dflow.snapshot()
        if snap.get("status") == "approved":
            tools = list(getattr(dflow, "tools", None) or [])
            worst, report = "OK", _tools_report(tools)
            discovery = str(getattr(dflow, "discovery_error", "") or "")
            if discovery:   # signed in, but listing tools failed (hermes 1.0 commits the grant anyway)
                worst, report = "WARN", f"signed in · tool discovery failed — {discovery}"
            if not b.reload_live(name):
                report += "\n(the running gateway did not report the server as loaded yet; it retries on its own)"
        else:
            report = f"FAIL connect — {snap.get('error') or 'sign-in did not finish'}"
    except Exception as exc:
        msg = b.exception_message(exc)
        report = f"FAIL connect — {msg}"
        if dflow is not None:
            dflow.mark_error(msg)
    finally:
        try:
            integ.cache().put(flow.item_id, worst, report)
            integ.invalidate_list_cache()
        except Exception:
            logger.debug("[parley] integrations: probe cache update failed", exc_info=True)
        flow.updated_at = _now()
        flow.worker_done.set()


async def start_oauth(item_id: str, requested_origin: Optional[str]) -> Dict[str, Any]:
    """Begin a browser OAuth flow for a remote MCP server item.
    Returns the flow view with `authorization_url` (or an error status)."""
    name = item_id[len(integ.ID_PREFIX) + len("mcp-"):] if item_id.startswith(integ.ID_PREFIX + "mcp-") else ""
    if not name:
        raise FlowError("only MCP server integrations can be connected here", 400)
    cfg = _mcp_server_cfg(name)
    if not cfg.get("url"):
        raise FlowError("stdio servers authenticate via env keys, not OAuth", 400)
    if cfg.get("headers") and cfg.get("auth") != "oauth":
        raise FlowError("this server uses header/API-key auth, not OAuth", 400)
    cfg["auth"] = "oauth"
    b = backend()
    flow = Flow("oauth", item_id, server=name)
    try:
        flow.dashboard = b.new_oauth_flow(
            flow_id=flow.flow_id, server=name, home=str(integ.hermes_home()),
            redirect_uri=(cfg.get("oauth") or {}).get("redirect_uri") or redirect_uri(name, requested_origin))
    except backends.Unsupported as e:
        raise FlowError(str(e), 501)
    except Exception as e:
        raise FlowError(f"this hermes build has no usable OAuth bridge: {e}", 501)
    _register(flow)
    threading.Thread(target=_run_oauth_worker, args=(flow, cfg), daemon=True, name=f"parley-oauth-{name}").start()
    try:
        await flow.dashboard.wait_for_authorization_url(timeout=30)
    except Exception as exc:
        flow.dashboard.mark_error(b.exception_message(exc))
    return flow.view()


def deliver_callback(server: str, *, code: Optional[str], state: Optional[str], error: Optional[str],
                     iss: Optional[str] = None) -> Dict[str, Any]:
    """The provider redirected the browser (via the proxy). Match on server
    + state and hand it to the waiting flow. Never raises; the proxy
    renders the message."""
    _gc()
    with _lock:
        candidates = [f for f in _flows.values() if f.kind == "oauth" and f.server == server and f.dashboard is not None]
    flow = next((f for f in candidates
                 if f.dashboard.expected_state is not None and state is not None
                 and secrets.compare_digest(f.dashboard.expected_state, state)), None)
    if flow is None:
        return {"ok": False, "status": "expired", "message": "This sign-in has expired. Go back to Parley and try again."}
    try:
        flow.dashboard.deliver_callback(code=code, state=state, error=error, iss=iss)
    except ValueError as exc:
        already = "already received" in str(exc)
        return {"ok": False, "status": "rejected", "message": "This sign-in link was already used." if already else "This sign-in link is not valid."}
    if error:
        return {"ok": False, "status": "denied", "message": f"The provider refused the sign-in ({error}). Go back to Parley for details."}
    return {"ok": True, "status": "received", "message": "Signed in. You can close this tab and go back to Parley."}


# ── Add: by URL + catalog ────────────────────────────────────────────────

def _by_url_entry() -> Dict[str, Any]:
    return {
        "provider": ADD_BY_URL, "name": "Remote MCP server (by URL)", "kind": "mcp",
        "description": "Any MCP server reachable over HTTP(S). If it asks for a sign-in, press Connect on its row afterwards.",
        "setup": "url", "installed": False, "needs_install": False, "docs_url": "", "transport": "http",
        "fields": [
            {"id": "name", "label": "Short name (a-z, 0-9, - or _)", "secret": False, "required": True},
            {"id": "url", "label": "Server URL (https://…)", "secret": False, "required": True},
        ],
    }


def catalog() -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = [_by_url_entry()]
    entries, installed = backend().catalog()
    for e in entries:
        auth = getattr(e, "auth", None)
        atype = str(getattr(auth, "type", "none") or "none")
        fields = [{"id": x.name, "label": x.prompt or x.name, "secret": bool(x.secret), "required": bool(x.required)}
                  for x in (getattr(auth, "env", None) or [])]
        setup = "oauth" if atype == "oauth" else ("api-key" if (atype == "api_key" or fields) else "none")
        out.append({
            "provider": e.name, "name": e.name.replace("_", " ").replace("-", " ").title() if e.name.islower() else e.name,
            "kind": "mcp", "description": e.description, "setup": setup, "fields": fields,
            "needs_install": getattr(e, "install", None) is not None,
            "installed": e.name in installed, "docs_url": str(getattr(e, "source", "") or ""),
            "transport": str(getattr(getattr(e, "transport", None), "type", "") or ""),
        })
    return out


def _run_install_worker(flow: Flow, entry: Any, env: Dict[str, str]) -> None:
    try:
        backend().install_catalog(entry, env)
        flow.finish("done", message=f"'{entry.name}' installed. " + ("Press Connect to sign in." if str(getattr(entry.auth, 'type', '')) == "oauth" else "Press Test to check it."))
    except Exception as exc:
        logger.exception("[parley] catalog install failed: %s", entry.name)
        flow.finish("error", error=str(exc) or exc.__class__.__name__)
    finally:
        integ.invalidate_list_cache()


def _check_url(url: str) -> str:
    url = (url or "").strip()
    p = urlparse(url)
    if p.scheme not in ("https", "http") or not p.hostname:
        raise FlowError("the URL must start with https:// (or http://)", 400)
    if p.username is not None or p.password is not None:
        raise FlowError("put credentials in a sign-in, not in the URL", 400)
    if any(c.isspace() for c in url) or len(url) > 2000:
        raise FlowError("that does not look like a URL", 400)
    return url


def asks_for_oauth(url: str, timeout: float = 10.0) -> bool:
    """The MCP authorization spec's own signal: an unauthenticated request
    answered 401 with ``WWW-Authenticate: Bearer`` (RFC 9728 discovery
    starts there). Checked before hermes' plain probe, whose 1.0 client
    folds a 401 into a transport error after retrying over SSE."""
    import json as _json
    import urllib.error
    import urllib.request
    body = _json.dumps({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "parley-probe", "version": "1"}}}).encode()
    req = urllib.request.Request(url, data=body, method="POST", headers={
        "Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 — the user's own server URL
            resp.read(0)
            return False
    except urllib.error.HTTPError as e:
        return e.code in (401, 403) and str(e.headers.get("WWW-Authenticate") or "").lower().startswith("bearer")
    except Exception:
        return False


def _save_needs_signin(flow: Flow, b: backends.Backend, name: str, url: str) -> None:
    if not b.save_server(name, {"url": url, "auth": "oauth"}):
        raise RuntimeError(f"'{name}' was rejected by hermes (suspicious configuration)")
    integ.cache().drop(flow.item_id)
    flow.finish("done", message=f"'{name}' added. It asks for a sign-in: press Connect on its row.")


def _run_add_url_worker(flow: Flow, name: str, url: str) -> None:
    """Probe without a sign-in. Answers → saved + loaded. Asks for a sign-in →
    saved as `auth: oauth` (no tokens yet) and the row offers Connect."""
    b = backend()
    try:
        if asks_for_oauth(url):
            _save_needs_signin(flow, b, name, url)
            return
        try:
            tools = b.add_plain(name, {"url": url})
        except backends.Unsupported:
            raise
        except Exception as exc:
            if b.failure_class(exc) != "auth_required":
                raise
            _save_needs_signin(flow, b, name, url)
            return
        integ.cache().put(flow.item_id, "OK", _tools_report(tools))
        flow.finish("done", message=f"'{name}' added · {len(tools)} tool(s).")
    except Exception as exc:
        msg = b.exception_message(exc)
        logger.info("[parley] add by URL failed: %s: %s", name, msg)
        flow.finish("error", error=f"Could not add '{name}': {msg}")
    finally:
        integ.invalidate_list_cache()


def start_add_url(name: str, url: str) -> Dict[str, Any]:
    name = (name or "").strip().lower()
    if not _SERVER_NAME_RE.match(name):
        raise FlowError("name: 1–24 characters of a-z, 0-9, - or _ (starting with a letter or digit)", 400)
    url = _check_url(url)
    if name in _mcp_servers():
        raise FlowError(f"an MCP server called '{name}' is already configured", 409)
    flow = Flow("install", integ.item_id("mcp", name), server=name)
    flow.status = "waiting"
    flow.message = f"Checking {urlparse(url).hostname}…"
    _register(flow)
    threading.Thread(target=_run_add_url_worker, args=(flow, name, url), daemon=True, name=f"parley-add-{name}").start()
    return flow.view()


def start_add(provider: str, env: Dict[str, str]) -> Dict[str, Any]:
    if not _PROVIDER_RE.match(provider or ""):
        raise FlowError("invalid provider", 400)
    env = {str(k): str(v) for k, v in (env or {}).items() if v is not None}
    if provider == ADD_BY_URL:
        undeclared = sorted(set(env) - {"name", "url"})
        if undeclared:
            raise FlowError(f"'{provider}' does not declare: {', '.join(undeclared)}", 400)
        return start_add_url(env.get("name", ""), env.get("url", ""))
    try:
        entry = backend().catalog_entry(provider)
        from hermes_cli.config import save_env_value, validate_env_var_name_for_write  # type: ignore
    except backends.Unsupported as e:
        raise FlowError(str(e), 501)
    except Exception as e:
        raise FlowError(f"this hermes build has no MCP catalog: {e}", 501)
    if entry is None:
        raise FlowError(f"no catalog entry '{provider}'", 404)
    specs = list(getattr(entry.auth, "env", None) or [])
    declared = {s.name for s in specs}
    undeclared = sorted(set(env) - declared)
    if undeclared:
        raise FlowError(f"'{provider}' does not declare: {', '.join(undeclared)}", 400)
    missing = [s.name for s in specs if s.required and not env.get(s.name)]
    if missing:
        raise FlowError(f"missing: {', '.join(missing)}", 400)
    try:
        for k in env:
            validate_env_var_name_for_write(k)
    except ValueError as exc:
        raise FlowError(str(exc), 400)
    # Secrets to .env first (install_entry keeps ${VAR} refs in config.yaml).
    for s in specs:
        if s.secret and env.get(s.name):
            save_env_value(s.name, env[s.name])
    flow = Flow("install", integ.item_id("mcp", entry.name), server=entry.name)
    flow.status = "waiting"
    _register(flow)
    threading.Thread(target=_run_install_worker, args=(flow, entry, env), daemon=True, name=f"parley-install-{entry.name}").start()
    return flow.view()


# ── per-item actions (what the pane renders as buttons) ──────────────────

_REMOVE_MCP = {"id": "remove", "label": "Remove", "flow": "confirm", "danger": True,
               "message": "Remove this MCP server from the agent? Its config entry and any saved sign-in are deleted; "
                          "its tools disappear from the running agent."}


def actions_for(item: Dict[str, Any]) -> List[Dict[str, Any]]:
    integ_meta = item.get("integration") or {}
    kind = integ_meta.get("kind")
    if kind == "mcp":
        cfg: Dict[str, Any] = {}
        try:
            cfg = _mcp_server_cfg(str(integ_meta.get("provider") or ""))
        except FlowError:
            return []
        out: List[Dict[str, Any]] = []
        if cfg.get("url") and (cfg.get("auth") == "oauth" or (not cfg.get("headers") and cfg.get("auth") in (None, "", "oauth"))):
            connected = integ_meta.get("connected") is True
            out.append({"id": "connect", "label": "Reconnect" if connected else "Connect", "flow": "oauth"})
        out.append(dict(_REMOVE_MCP))
        return out
    if kind == "custom":
        return [{"id": "remove", "label": "Remove", "flow": "confirm", "danger": True,
                 "message": "Remove this integration from the registry? Its YAML file is deleted; nothing else changes."}]
    return []


def _remove_mcp(name: str, item_id: str) -> None:
    try:
        backend().remove_server(name)
    except KeyError:
        raise FlowError("not configured any more", 404)
    except backends.Unsupported as e:
        raise FlowError(str(e), 501)
    integ.cache().drop(item_id)
    integ.invalidate_list_cache()


async def run_action(item_id: str, action: str, body: Dict[str, Any]) -> Dict[str, Any]:
    items = {it["id"]: it for it in integ.list_items()}
    item = items.get(item_id)
    if item is None:
        raise FlowError("no such integration", 404)
    allowed = {a["id"]: a for a in actions_for(item)}
    if action == "test":
        # Same as POST …/run; offered here so clients can drive every action through one route.
        view = integ.run_item(item_id)
        if view is None:
            raise FlowError("nothing to test", 400)
        return {"flow_id": None, "kind": "run", "status": "done", "item": view}
    if action not in allowed:
        raise FlowError(f"'{action}' is not available for this integration", 400)
    if allowed[action]["flow"] == "oauth":
        return await start_oauth(item_id, body.get("origin") if isinstance(body, dict) else None)
    kind = item["integration"].get("kind")
    provider = str(item["integration"].get("provider") or "")
    if allowed[action]["flow"] == "confirm" and action == "remove" and kind == "custom":
        ok = integ.remove_custom(provider)
        if not ok:
            raise FlowError("not in the registry any more", 404)
        return {"flow_id": None, "kind": "confirm", "status": "done", "message": f"'{item['name']}' removed."}
    if allowed[action]["flow"] == "confirm" and action == "remove" and kind == "mcp":
        await asyncio.get_running_loop().run_in_executor(None, _remove_mcp, provider, item_id)
        return {"flow_id": None, "kind": "confirm", "status": "done", "message": f"'{item['name']}' removed."}
    raise FlowError("unsupported flow", 400)
