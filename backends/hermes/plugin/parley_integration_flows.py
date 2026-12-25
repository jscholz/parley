"""Connect / add / remove flows for Settings › Integrations.

Parley renders what it is told; everything that knows what an OAuth flow,
a catalog entry or an MCP server is lives here, on top of hermes' own
machinery. Which hermes modules that machinery is depends on the hermes
line; this file never names one — ``parley_integration_backends`` holds one
adapter per line (0.23.x, 1.0.x) behind a small seam.

- **OAuth (browser)** for remote MCP servers (``auth: oauth``, incl. dynamic
  client registration): hermes' dashboard callback bridge — the SDK does
  discovery, DCR, PKCE and the token exchange and keeps tokens in
  ``$HERMES_HOME/mcp-tokens``; the browser callback comes back through the
  Parley proxy (``<origin>/api/parley/integrations/oauth/callback/<server>``
  → proxy → ``GET /v1/health/oauth/callback/<server>`` here), so the browser
  may be on a different machine from the agent. A finished sign-in is loaded
  into the running gateway (no restart).
- **Add** — the generic "remote MCP server by URL" entry (every hermes) plus
  hermes' curated MCP catalog where the build still has one (0.23.x).
- **Remove** — any configured MCP server: config entry, saved sign-in and
  the live connection.

Security model (2026-12-25 review):

- *Redirect origin.* The proxy derives it from the request it received (its
  own origin / X-Forwarded-Host from a local TLS front / PARLEY_TRUSTED_ORIGINS)
  and refuses anything else; here it must still be ``https://`` (``http://``
  only for a loopback host) or the flow does not start. Every Connect makes
  hermes drop the old client registration and register again (DCR) with the
  current redirect URI, so moving to another allowed origin simply
  re-registers.
- *Callback binding.* The callback completes only the flow that is waiting
  for exactly that server, by the ``state`` the flow's OAuth client minted
  (random, compared in constant time), once, within CALLBACK_TTL_S. There is
  no browser-session binding — this deployment has no login: whoever can
  reach the proxy is the owner. So the state protects against a stale,
  replayed or forged callback from someone who never saw this flow's
  authorization URL; it does NOT protect against someone who can already read
  the flow (they can reach the proxy, so they are the owner by design) and
  completes it with an authorization code for an account of their own.
- *Addresses.* ``parley_url_guard``: https for every host name; plain http only
  for a loopback/private IP literal or localhost (no DNS answer can steer a
  plain-http request); never link-local/metadata. The one probe Parley makes
  is pinned to the checked address, never follows a redirect and is bounded in
  time. The same check runs on every Connect and Test; a saved server that
  breaks it is shown as "address not allowed" with only Remove offered.
- *Races.* See the lock order above ``_flows``: Connect, Add and Remove of
  one server are serialised; a cancel that lands while hermes is saving is
  rolled back.
- *Secrets.* Flow documents, probe reports and log lines carry no token,
  code, verifier or client secret: error text is redacted and add failures
  are reported by class, not by the server's own words.

A Flow is a small dict Parley polls::

    {"flow_id", "item_id", "kind": "oauth"|"install", "status":
     "starting"|"waiting"|"done"|"error"|"cancelled",
     "authorization_url"?, "error"?, "message"?, "created_at", "updated_at"}
"""
from __future__ import annotations

import asyncio
import ipaddress
import logging
import re
import secrets
import threading
import time
from typing import Any, Dict, List, Optional
from urllib.parse import quote, urlsplit

from . import parley_integration_backends as backends
from . import parley_integrations as integ
from . import parley_url_guard as guard

logger = logging.getLogger(__name__)

FLOW_TTL_S = 30 * 60
CALLBACK_TTL_S = 10 * 60
MAX_LIVE_FLOWS = 8
REMOVE_WAIT_S = 15.0
_PROVIDER_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
# Names Add creates: int-mcp-<name> must stay ≤ 32 chars (health-id charset).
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


def _is_loopback_host(host: str) -> bool:
    h = (host or "").strip("[]").lower()
    if h == "localhost" or h.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def safe_browser_url(url: Optional[str]) -> Optional[str]:
    """A URL the user's browser may be sent to (parley_url_guard.browser_url)."""
    return guard.browser_url(url)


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
        self.worker_done = threading.Event()  # set only when the worker thread has exited
        self.cancel_requested = threading.Event()
        self.removed = False                # a Remove superseded this flow: record nothing
        self.refusal: Optional[str] = None  # Parley ended it (timeout / unsafe page): an error, not a cancel
        self.thread: Optional[threading.Thread] = None

    def view(self) -> Dict[str, Any]:
        if self.dashboard is not None:
            snap = self.dashboard.snapshot()
            url = snap.get("authorization_url")
            self.authorization_url = safe_browser_url(url)
            ds = snap.get("status")
            if self.refusal and ds != "approved":
                self.status, self.authorization_url = "error", None
            elif getattr(self.dashboard, "cancelled", False) and ds != "approved":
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
            self.error = None if ds == "approved" else (self.refusal or guard.redact(snap.get("error") or "") or None)
            if url and not self.authorization_url and self.status == "waiting":
                self.status, self.error = "error", "the server's sign-in page is not an https:// address"
        elif self.cancel_requested.is_set() and not self.worker_done.is_set():
            self.status, self.message = "waiting", "Cancelling…"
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
        """Record the outcome (the worker's last act; worker_done is set by _spawn)."""
        self.status, self.error, self.message = status, (guard.redact(error) or None), message
        self.updated_at = _now()


# Lock order: _server_lock(name) BEFORE _lock, never the other way round.
#   _server_lock(name) — held across "read config → validate → register the flow
#                        (→ claim hermes' attempt slot → start the worker)" by
#                        Connect and Add, and across "cancel + wait for flows →
#                        remove" by Remove, so neither can interleave with the other.
#   _lock              — guards the _flows dict and _server_locks only; held briefly.
_flows: Dict[str, Flow] = {}
_lock = threading.Lock()
_server_locks: Dict[str, threading.Lock] = {}


def _server_lock(server: str) -> threading.Lock:
    with _lock:
        return _server_locks.setdefault(server, threading.Lock())


def _gc() -> None:
    cutoff = _now() - FLOW_TTL_S
    with _lock:
        for fid in [f for f, fl in _flows.items() if fl.created_at < cutoff and fl.worker_done.is_set()]:
            _flows.pop(fid, None)


def get_flow(flow_id: str) -> Optional[Flow]:
    _gc()
    return _flows.get(flow_id)


def _register(flow: Flow) -> None:
    _gc()
    with _lock:
        live = [f for f in _flows.values() if not f.worker_done.is_set()]
        if len(live) >= MAX_LIVE_FLOWS:
            raise FlowError("too many integration flows in progress", 429)
        if flow.server and any(f.server == flow.server for f in live):
            raise FlowError(f"a flow for '{flow.server}' is already in progress", 409)
        _flows[flow.flow_id] = flow


def _spawn(flow: Flow, target, *args) -> None:
    def run() -> None:
        try:
            target(flow, *args)
        except Exception:
            logger.exception("[parley] integrations: %s worker for '%s' crashed", flow.kind, flow.server)
            if flow.status not in ("done", "error", "cancelled"):
                flow.finish("error", error="internal error (see the agent log)")
        finally:
            flow.updated_at = _now()
            flow.worker_done.set()
    flow.thread = threading.Thread(target=run, daemon=True, name=f"parley-{flow.kind}-{flow.server}")
    flow.thread.start()


def _unregister(flow: Flow) -> None:
    """Undo _register for a flow whose worker never started (no slot leak)."""
    with _lock:
        _flows.pop(flow.flow_id, None)
    flow.worker_done.set()


def cancel_flow(flow_id: str) -> Dict[str, Any]:
    flow = get_flow(flow_id)
    if flow is None:
        return {"ok": True, "status": "expired"}
    flow.cancel_requested.set()
    if flow.dashboard is not None:
        backend().cancel_oauth(flow.dashboard)
    return {"ok": True, "status": flow.view()["status"]}


def shutdown(timeout: float = 5.0) -> None:
    """Gateway shutdown: cancel live flows and give their workers a moment to
    unwind (rollback / no half-written commit) before the process exits."""
    with _lock:
        live = [f for f in _flows.values() if not f.worker_done.is_set()]
    for f in live:
        f.cancel_requested.set()
        if f.dashboard is not None:
            try:
                backend().cancel_oauth(f.dashboard)
            except Exception:
                logger.debug("[parley] integrations: cancel on shutdown failed", exc_info=True)
    end = time.monotonic() + timeout
    for f in live:
        if f.thread is not None:
            f.thread.join(max(0.0, end - time.monotonic()))


# ── redirect origin ──────────────────────────────────────────────────────

def redirect_origin(requested: Optional[str]) -> str:
    """The origin the user's browser follows back to the proxy. The proxy
    derives it from the request it received and refuses anything else; here
    it must still be a bare https origin (http only for a loopback host).
    PARLEY_PUBLIC_ORIGIN is the fallback for a client that sent none."""
    allowed = {o for o in (_bare_origin(x) for x in
               f"{integ._env('PARLEY_PUBLIC_ORIGIN')},{integ._env('PARLEY_TRUSTED_ORIGINS')}".split(",")) if o}
    for cand in (requested, integ._env("PARLEY_PUBLIC_ORIGIN")):
        c = (cand or "").strip().rstrip("/")
        if not c:
            continue
        o = _bare_origin(c)
        if o is None:
            raise FlowError("the Parley address this request came from is not a valid origin", 400)
        if not (o.startswith("https://") or _is_loopback_host(urlsplit(o).hostname or "")):
            raise FlowError("sign-in needs Parley opened over https:// (plain http:// only on this machine itself)", 400)
        # When the agent is told its public address(es), nothing else is accepted
        # (loopback stays usable on the box itself).
        if allowed and o not in allowed and not _is_loopback_host(urlsplit(o).hostname or ""):
            raise FlowError(f"{o} is not one of this Parley's configured addresses (PARLEY_PUBLIC_ORIGIN / PARLEY_TRUSTED_ORIGINS)", 400)
        return o
    raise FlowError("no Parley address to send the sign-in back to (open Parley over https://, "
                    "or set PARLEY_PUBLIC_ORIGIN)", 400)


def _bare_origin(value: str) -> Optional[str]:
    """The CANONICAL ``scheme://host[:port]`` (lower-case, default port dropped,
    IPv6 compressed), or None when the value carries anything else (path,
    query, fragment, userinfo — even empty — a zone id, an empty or zero port)."""
    import ipaddress
    v = (value or "").strip().rstrip("/")
    if not v or v.endswith(":") or any(not (0x21 <= ord(c) <= 0x7E) or c == "\\" for c in v):
        return None
    try:
        p = urlsplit(v)
        port = p.port
    except ValueError:
        return None
    if p.scheme not in ("https", "http") or not p.hostname or p.path or p.query or p.fragment \
            or "@" in p.netloc or "%" in p.netloc or port == 0:
        return None
    host = p.hostname.lower()
    try:
        ip = ipaddress.ip_address(host)
        host = f"[{ip.compressed}]" if ip.version == 6 else ip.compressed
    except ValueError:
        pass
    default = 443 if p.scheme == "https" else 80
    return f"{p.scheme}://{host}" + (f":{port}" if port and port != default else "")


def redirect_uri(server: str, requested_origin: Optional[str]) -> str:
    return f"{redirect_origin(requested_origin)}/api/parley/integrations/oauth/callback/{quote(server, safe='')}"


# ── OAuth (browser) ──────────────────────────────────────────────────────

def _mcp_servers() -> Dict[str, Any]:
    servers = integ._load_config().get("mcp_servers") or {}
    return servers if isinstance(servers, dict) else {}


def _mcp_server_cfg(name: str) -> Dict[str, Any]:
    cfg = _mcp_servers().get(name)
    if not isinstance(cfg, dict):
        raise FlowError(f"MCP server '{name}' is not configured", 404)
    return dict(cfg)


def _check_server_name(name: str) -> None:
    if not backends._safe_name(name) or len(name) > 128:
        raise FlowError("this server's name cannot be managed from Parley (use `hermes mcp` on the agent)", 400)


def _tools_report(tools: List[Any]) -> str:
    names = [str((t.get("name") if isinstance(t, dict) else t[0]) or "") for t in tools]
    report = f"connected · {len(names)} tool(s)\n" + "\n".join(f"OK   {n}" for n in names[:40])
    if len(names) > 40:
        report += f"\n… and {len(names) - 40} more"
    return report


def _record(flow: Flow, worst: str, report: str) -> None:
    if flow.removed:
        return
    try:
        integ.cache().put(flow.item_id, worst, guard.redact(report))
        integ.invalidate_list_cache()
    except Exception:
        logger.debug("[parley] integrations: probe cache update failed", exc_info=True)


def _run_oauth_worker(flow: Flow, cfg: Dict[str, Any]) -> None:
    """Thread body: hermes' sign-in (via the backend), then load the server
    into the running gateway, then record the outcome on the item."""
    dflow = flow.dashboard
    name = flow.server
    b = backend()
    b.run_oauth(dflow, name, cfg)
    snap = dflow.snapshot()
    if snap.get("status") == "approved" and not flow.removed:
        tools = list(getattr(dflow, "tools", None) or [])
        worst, report = "OK", _tools_report(tools)
        discovery = str(getattr(dflow, "discovery_error", "") or "")
        if discovery:   # signed in, but listing tools failed (hermes commits the grant anyway)
            worst, report = "WARN", "signed in · tool discovery failed — " + discovery
        if not b.reload_live(name):
            worst = "WARN"
            report += "\n(the running gateway has not loaded the server yet; it retries on its own)"
        _record(flow, worst, report)
    elif snap.get("status") == "error" and not getattr(dflow, "cancelled", False):
        _record(flow, "FAIL", "FAIL connect — " + str(snap.get("error") or "sign-in did not finish"))


def _connect_cfg(name: str) -> Dict[str, Any]:
    cfg = _mcp_server_cfg(name)
    if not cfg.get("url"):
        raise FlowError("stdio servers authenticate via env keys, not OAuth", 400)
    if cfg.get("headers") and cfg.get("auth") != "oauth":
        raise FlowError("this server uses header/API-key auth, not OAuth", 400)
    return cfg


def _begin_oauth(name: str, item_id: str, requested_origin: Optional[str]) -> Flow:
    """Synchronous half of Connect. The address check (DNS included) runs
    BEFORE the server's lock; under the lock the config is read again and must
    still hold the same address, then the flow is registered, hermes' attempt
    slot claimed and the worker started — no network I/O while the lock is
    held. A Remove therefore never waits on DNS: it waits only for this short
    critical section, then at most REMOVE_WAIT_S (15 s) for flows to unwind."""
    _check_server_name(name)
    b = backend()
    if not b.available:
        raise FlowError(f"Connect is unavailable on this Hermes version: {b.reason}", 501)
    checked_url = str(_connect_cfg(name)["url"])
    try:
        guard.check(checked_url)
    except guard.Unresolvable as e:
        raise FlowError(f"{e}; check the server's address", 400)
    except guard.UrlRefused as e:
        raise FlowError(f"this server's address is not allowed: {e}", 400)
    with _server_lock(name):
        cfg = _connect_cfg(name)            # removed meanwhile → 404
        if str(cfg["url"]) != checked_url:
            raise FlowError("this server's address changed while connecting; try again", 409)
        cfg["auth"] = "oauth"
        pinned = (cfg.get("oauth") or {}).get("redirect_uri")   # an operator-pinned redirect (pre-registered client)
        uri = str(pinned) if pinned else redirect_uri(name, requested_origin)
        flow = Flow("oauth", item_id, server=name)
        try:
            flow.dashboard = b.new_oauth_flow(flow_id=flow.flow_id, server=name, home=str(integ.hermes_home()), redirect_uri=uri)
        except Exception as e:
            logger.exception("[parley] integrations: cannot create the OAuth bridge for '%s'", name)
            raise FlowError(f"Connect is unavailable on this Hermes version: {type(e).__name__}", 501)
        _register(flow)
        try:
            b.prepare_oauth(flow.dashboard, name)
            _spawn(flow, _run_oauth_worker, cfg)
        except Exception as e:
            logger.exception("[parley] integrations: could not start the sign-in for '%s'", name)
            try:
                b.cancel_oauth(flow.dashboard)
            except Exception:
                pass
            _unregister(flow)
            raise FlowError(f"could not start the sign-in: {type(e).__name__}", 500)
    return flow


async def start_oauth(name: str, item_id: str, requested_origin: Optional[str]) -> Dict[str, Any]:
    """Begin a browser OAuth flow for the configured MCP server ``name``.
    Returns the flow view with `authorization_url` (or an error status)."""
    b = backend()
    flow = await asyncio.get_running_loop().run_in_executor(None, _begin_oauth, name, item_id, requested_origin)
    def cancelled() -> bool:
        return flow.cancel_requested.is_set() or bool(getattr(flow.dashboard, "cancelled", False))
    try:
        await flow.dashboard.wait_for_authorization_url(timeout=30)
    except Exception as exc:
        if not cancelled():                 # a Cancel / Remove meanwhile stays "cancelled"
            why = "in time" if isinstance(exc, TimeoutError) else "(" + guard.redact(b.exception_message(exc))[:200] + ")"
            flow.refusal = f"the server did not offer a sign-in page {why}"
            b.cancel_oauth(flow.dashboard)
    url = flow.dashboard.snapshot().get("authorization_url")
    if url and not safe_browser_url(url) and not cancelled():
        logger.warning("[parley] integrations: '%s' advertised a non-https sign-in page; refused", name)
        flow.refusal = "the server's sign-in page is not an https:// address, so Parley did not use it"
        b.cancel_oauth(flow.dashboard)
    return flow.view()


def deliver_callback(server: str, *, code: Optional[str], state: Optional[str], error: Optional[str],
                     iss: Optional[str] = None) -> Dict[str, Any]:
    """The provider redirected the browser (via the proxy). Only a flow that
    is waiting for exactly this server, younger than CALLBACK_TTL_S, with
    this state, is completed — once. Never raises; the proxy renders the message."""
    _gc()
    cutoff = _now() - CALLBACK_TTL_S
    with _lock:
        candidates = [f for f in _flows.values() if f.kind == "oauth" and f.server == server and f.dashboard is not None
                      and not f.worker_done.is_set() and f.created_at >= cutoff]
    flow = next((f for f in candidates
                 if f.dashboard.snapshot().get("status") == "authorization_required"
                 and f.dashboard.expected_state is not None and state is not None
                 and secrets.compare_digest(str(f.dashboard.expected_state), str(state))), None)
    if flow is None:
        return {"ok": False, "status": "expired", "message": "This sign-in has expired or was already used. Go back to Parley and try again."}
    if not code and not error:
        # Not delivered: the flow keeps waiting for a real answer from the provider.
        return {"ok": False, "status": "rejected", "message": "This sign-in link is not valid (no code)."}
    try:
        flow.dashboard.deliver_callback(code=code, state=state, error=error, iss=iss)
    except ValueError as exc:
        already = "already received" in str(exc)
        return {"ok": False, "status": "rejected", "message": "This sign-in link was already used." if already else "This sign-in link is not valid."}
    if error:
        safe = error if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", error) else "error"
        return {"ok": False, "status": "denied", "message": f"The provider refused the sign-in ({safe}). Go back to Parley for details."}
    return {"ok": True, "status": "received", "message": "Signed in. You can close this tab and go back to Parley."}


# ── Add: by URL + catalog ────────────────────────────────────────────────

def _by_url_entry() -> Dict[str, Any]:
    return {
        "provider": ADD_BY_URL, "name": "Remote MCP server (by URL)", "kind": "mcp",
        "description": "Any MCP server: https:// for any host name; http:// only for localhost or a private-network IP address. "
                       "If it asks for a sign-in, press Connect on its row afterwards.",
        "setup": "url", "installed": False, "needs_install": False, "docs_url": "", "transport": "http",
        "fields": [
            {"id": "name", "label": "Short name (a-z, 0-9, - or _)", "secret": False, "required": True},
            {"id": "url", "label": "Server URL (https://…)", "secret": False, "required": True},
        ],
    }


def catalog() -> List[Dict[str, Any]]:
    b = backend()
    if not b.available:
        # Honest, not silent: the pane's Unavailable row explains; Add offers Custom only.
        return []
    out: List[Dict[str, Any]] = [_by_url_entry()]
    entries, installed = b.catalog()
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
            "installed": e.name in installed, "docs_url": str(getattr(e, "source", "") or "") if safe_browser_url(str(getattr(e, "source", "") or "")) else "",
            "transport": str(getattr(getattr(e, "transport", None), "type", "") or ""),
        })
    return out


def _run_install_worker(flow: Flow, entry: Any, env: Dict[str, str], secret_env: Dict[str, str]) -> None:
    try:
        if flow.cancel_requested.is_set():
            flow.finish("cancelled", error="Cancelled by user")
            return
        from hermes_cli.config import save_env_value  # type: ignore
        for k, v in secret_env.items():
            save_env_value(k, v)
        backend().install_catalog(entry, env)
        if flow.cancel_requested.is_set():
            _roll_back(flow, entry.name)
            return
        flow.finish("done", message=f"'{entry.name}' installed. " + ("Press Connect to sign in." if str(getattr(entry.auth, 'type', '')) == "oauth" else "Press Test to check it."))
    except Exception as exc:
        logger.warning("[parley] catalog install failed: %s: %s", entry.name, guard.redact(str(exc)))
        flow.finish("error", error=f"Could not install '{entry.name}' (see the agent log)")
    finally:
        integ.invalidate_list_cache()


_ADD_FAILURES = {
    "auth_required": "the server refused the connection without credentials",
    "connect_failed": "it did not answer as an MCP server",
    "config_invalid": "hermes did not accept that address",
    "config_rejected": "hermes rejected the configuration",
}


def _roll_back(flow: Flow, name: str) -> None:
    """A cancel arrived while hermes was already saving: take it out again."""
    try:
        backend().remove_server(name)
        flow.finish("cancelled", error="Cancelled by user (what was saved has been removed again)")
    except KeyError:
        flow.finish("cancelled", error="Cancelled by user")
    except Exception as exc:
        logger.warning("[parley] integrations: rollback of '%s' failed: %s", name, guard.redact(str(exc)))
        flow.finish("error", error=f"Cancelled, but '{name}' could not be removed again; remove it from its row")
    integ.cache().drop(flow.item_id)


def _save_needs_signin(flow: Flow, b: backends.Backend, name: str, url: str) -> None:
    if flow.cancel_requested.is_set():
        flow.finish("cancelled", error="Cancelled by user")
        return
    if not b.save_server(name, {"url": url, "auth": "oauth"}):
        flow.finish("error", error=f"Could not add '{name}': hermes rejected the configuration")
        return
    integ.cache().drop(flow.item_id)
    flow.finish("done", message=f"'{name}' added. It asks for a sign-in: press Connect on its row.")


def _run_add_url_worker(flow: Flow, name: str, target: guard.Target) -> None:
    """One bounded, pinned, unauthenticated probe decides: a 401 + Bearer →
    saved as `auth: oauth` (the row offers Connect); a redirect → refused;
    no answer → refused; anything else → hermes probes, saves and loads it."""
    b = backend()
    host = target.host
    try:
        res = guard.probe(target, abort=flow.cancel_requested)
        if flow.cancel_requested.is_set():
            flow.finish("cancelled", error="Cancelled by user")
            return
        if res.redirects:
            flow.finish("error", error=f"Could not add '{name}': {host} answered with a redirect — enter the server's final address")
            return
        if res.status == 0:
            flow.finish("error", error=f"Could not add '{name}': no answer from {host} ({res.error})")
            return
        if res.asks_for_oauth:
            _save_needs_signin(flow, b, name, target.url)
            return
        try:
            tools, warning = b.add_plain(name, {"url": target.url})
        except backends.Unsupported as e:
            flow.finish("error", error=f"Could not add '{name}': {e}")
            return
        except Exception as exc:
            cls = b.failure_class(exc)
            logger.info("[parley] add by URL failed: %s (%s): %s", name, cls, guard.redact(b.exception_message(exc)))
            # hermes says it needs credentials. Unless the server named a NON-Bearer
            # scheme (Basic, an API key …), that is an OAuth server — incl. ones that
            # send no challenge on POST, or SSE servers that answer 405 to POST.
            www = res.www_authenticate.strip().lower()
            if cls == "auth_required" and (not www or www.startswith("bearer")):
                _save_needs_signin(flow, b, name, target.url)
                return
            flow.finish("error", error=f"Could not add '{name}': {_ADD_FAILURES.get(cls, 'it did not answer as an MCP server')}")
            return
        if flow.cancel_requested.is_set():
            _roll_back(flow, name)
            return
        _record(flow, "WARN" if warning else "OK", _tools_report(tools) + (f"\n{warning}" if warning else ""))
        flow.finish("done", message=f"'{name}' added · {len(tools)} tool(s)." + (f" Note: {warning}" if warning else ""))
    finally:
        integ.invalidate_list_cache()


def start_add_url(name: str, url: str) -> Dict[str, Any]:
    name = (name or "").strip().lower()
    if not _SERVER_NAME_RE.match(name):
        raise FlowError("name: 1–24 characters of a-z, 0-9, - or _ (starting with a letter or digit)", 400)
    b = backend()
    if not b.available:
        raise FlowError(f"Add is unavailable on this Hermes version: {b.reason}", 501)
    try:
        target = guard.check(url)
    except guard.UrlRefused as e:
        raise FlowError(str(e), 400)
    with _server_lock(name):
        if name in _mcp_servers():
            raise FlowError(f"an MCP server called '{name}' is already configured", 409)
        flow = Flow("install", integ.item_id("mcp", name), server=name)
        flow.status = "waiting"
        flow.message = f"Checking {target.host}…"
        _register(flow)
        try:
            _spawn(flow, _run_add_url_worker, name, target)
        except Exception:
            _unregister(flow)
            raise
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
    b = backend()
    try:
        entry = b.catalog_entry(provider)
        from hermes_cli.config import validate_env_var_name_for_write  # type: ignore
    except backends.Unsupported as e:
        raise FlowError(str(e), 501)
    except ImportError as e:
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
    flow = Flow("install", integ.item_id("mcp", entry.name), server=entry.name)
    flow.status = "waiting"
    # Secrets go to .env in the worker, just before install_entry keeps ${VAR} refs in config.yaml.
    secret_env = {s.name: env[s.name] for s in specs if s.secret and env.get(s.name)}
    with _server_lock(entry.name):
        _register(flow)     # 409/429 BEFORE anything is written
        try:
            _spawn(flow, _run_install_worker, entry, env, secret_env)
        except Exception:
            _unregister(flow)
            raise
    return flow.view()


# ── per-item actions (what the pane renders as buttons) ──────────────────

_REMOVE_MCP = {"id": "remove", "label": "Remove", "flow": "confirm", "danger": True,
               "message": "Remove this MCP server from the agent? Its config entry and any saved sign-in are deleted; "
                          "its tools disappear from the running agent."}


def address_allowed(url: str) -> bool:
    try:
        guard.check_static(url)
        return True
    except guard.UrlRefused:
        return False


def actions_for(item: Dict[str, Any]) -> List[Dict[str, Any]]:
    integ_meta = item.get("integration") or {}
    kind = integ_meta.get("kind")
    if kind == "mcp":
        name = str(integ_meta.get("provider") or "")
        if not backends._safe_name(name):
            return []
        try:
            cfg = _mcp_server_cfg(name)
        except FlowError:
            return []
        out: List[Dict[str, Any]] = []
        if cfg.get("url") and not address_allowed(str(cfg["url"])):
            return [dict(_REMOVE_MCP)]       # "address not allowed": fix it with hermes, or remove it
        if cfg.get("url") and (cfg.get("auth") == "oauth" or (not cfg.get("headers") and cfg.get("auth") in (None, "", "oauth"))):
            connected = integ_meta.get("connected") is True
            out.append({"id": "connect", "label": "Reconnect" if connected else "Connect", "flow": "oauth"})
        out.append(dict(_REMOVE_MCP))
        return out
    if kind == "custom":
        return [{"id": "remove", "label": "Remove", "flow": "confirm", "danger": True,
                 "message": "Remove this integration from the registry? Its YAML file is deleted; nothing else changes."}]
    return []


def _remove_mcp(name: str, item_id: str) -> Dict[str, Any]:
    """Cancel every flow for the server and wait for its worker to unwind
    (rollback included), THEN remove — so nothing a late callback or a
    cancelled add does can bring the server or its tokens back."""
    _check_server_name(name)
    with _server_lock(name):
        with _lock:
            mine = [f for f in _flows.values() if f.server == name and not f.worker_done.is_set()]
        for f in mine:
            f.removed = True
            f.cancel_requested.set()
            if f.dashboard is not None:
                backend().cancel_oauth(f.dashboard)
        end = time.monotonic() + REMOVE_WAIT_S
        for f in mine:
            if not f.worker_done.wait(max(0.0, end - time.monotonic())):
                raise FlowError(f"a sign-in for '{name}' is still finishing; try Remove again in a moment", 409)
        try:
            backend().remove_server(name)
        except KeyError:
            raise FlowError("not configured any more", 404)
        except backends.Unsupported as e:
            raise FlowError(str(e), 501)
        except backends.CleanupIncomplete as e:
            integ.cache().drop(item_id)
            integ.invalidate_list_cache()
            return {"flow_id": None, "kind": "confirm", "status": "error",
                    "error": f"'{name}' was removed from the agent's config, but {e}"}
        integ.cache().drop(item_id)
        integ.invalidate_list_cache()
        return {"flow_id": None, "kind": "confirm", "status": "done", "message": f"'{name}' removed."}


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
    kind = item["integration"].get("kind")
    provider = str(item["integration"].get("provider") or "")
    if allowed[action]["flow"] == "oauth":
        if kind != "mcp":
            raise FlowError("only MCP server integrations can be connected here", 400)
        return await start_oauth(provider, item_id, body.get("origin") if isinstance(body, dict) else None)
    if allowed[action]["flow"] == "confirm" and action == "remove" and kind == "custom":
        ok = integ.remove_custom(provider)
        if not ok:
            raise FlowError("not in the registry any more", 404)
        return {"flow_id": None, "kind": "confirm", "status": "done", "message": f"'{item['name']}' removed."}
    if allowed[action]["flow"] == "confirm" and action == "remove" and kind == "mcp":
        return await asyncio.get_running_loop().run_in_executor(None, _remove_mcp, provider, item_id)
    raise FlowError("unsupported flow", 400)
