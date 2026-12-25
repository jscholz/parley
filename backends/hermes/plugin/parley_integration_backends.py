"""Version adapters for Settings › Integrations flows.

``parley_integration_flows`` owns ONE flow abstraction (the Flow document
Parley polls, the redirect through the proxy, the per-item actions). Every
line that names a hermes module lives here instead, one class per hermes
line, all with the same small surface:

    new_oauth_flow(flow_id, server, home, redirect_uri) -> DashboardOAuthFlow
    prepare_oauth(dflow, server)       # synchronous: claim the server in hermes' attempt table
    run_oauth(dflow, server, cfg)      # blocking (worker thread); settles dflow, never raises
    cancel_oauth(dflow) -> bool        # True = it had already committed (the sign-in stays)
    exception_message(exc) -> str
    tokens_present(server) -> bool
    reload_live(server) -> bool        # running gateway in step with config
    add_plain(server, cfg) -> (tools, warning)
    failure_class(exc) -> str          # "auth_required" | "connect_failed" | …
    save_server(server, cfg) -> bool
    remove_server(server)              # config + tokens + live connection; raises CleanupIncomplete
    catalog() / catalog_entry(name) / install_catalog(entry, env)

Both lines drive the sign-in with hermes' OWN worker,
``tools.connectors.mcp_oauth.run_worker`` (present since 0.23): snapshot +
rollback, the commit fence against a concurrent cancel, the config save
check, the live reconnect of a server hermes already runs. What differs:

``LegacyHermes`` — 0.23.x: the bridge is ``tools.mcp_dashboard_oauth``,
tokens ``tools.mcp_oauth``, live set ``tools.mcp_tool_discovery``, catalog
``hermes_cli.mcp_catalog``.

``Hermes1`` — 1.0.x: the bridge is ``tools.mcp.auth.flows``, tokens
``tools.mcp.auth.storage``, plain installs / removal / live registration
``tools.connectors.mcp_ops``. No MCP catalog (the 1.0 plugin catalog installs
third-party code behind a consent card; not offered here).

A bound ``DashboardOAuthFlow`` makes hermes skip its loopback listener and
CIMD and register the client (DCR) with exactly our redirect URI
(1.0: tools/mcp/auth/flows.py ``_configure_callback_port``).

``current()`` picks by capability: every module AND attribute an adapter
needs must import. A line whose marker module is present but whose other
pieces fail becomes ``Unavailable(reason)`` — the pane says so — and is
re-probed after a minute instead of being cached for the life of the
process.
"""
from __future__ import annotations

import importlib
import inspect
import logging
import threading
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import parley_url_guard as guard

logger = logging.getLogger(__name__)


class Unsupported(RuntimeError):
    """This hermes build has no machinery for the requested operation."""


class CleanupIncomplete(RuntimeError):
    """Remove took the server out of config, but something was left behind."""


def _safe_name(server: str) -> bool:
    return bool(server) and server not in (".", "..") and not any(c in server for c in "/\\\0")


class Backend:
    """No usable hermes machinery: every flow answers 501, status/Test still work."""

    name = "none"
    reason = "this hermes build has no MCP sign-in machinery Parley knows"

    @property
    def available(self) -> bool:
        return False

    def _unsupported(self) -> Unsupported:
        return Unsupported(f"unavailable on this Hermes version: {self.reason}")

    def new_oauth_flow(self, *, flow_id: str, server: str, home: str, redirect_uri: str) -> Any:
        raise self._unsupported()

    def prepare_oauth(self, dflow: Any, server: str) -> None:
        return None

    def run_oauth(self, dflow: Any, server: str, cfg: Dict[str, Any]) -> None:
        dflow.mark_error(str(self._unsupported()))

    def cancel_oauth(self, dflow: Any) -> bool:
        dflow.mark_error("Cancelled by user", cancelled=True)
        return False

    def exception_message(self, exc: BaseException) -> str:
        return str(exc) or type(exc).__name__

    def tokens_present(self, server: str) -> bool:
        """Fallback: a token file holding an access token (safe names only)."""
        import json
        from . import parley_integrations as integ
        if not _safe_name(server):
            return False
        try:
            data = json.loads((integ.hermes_home() / "mcp-tokens" / f"{server}.json").read_text())
            return isinstance(data, dict) and bool(data.get("access_token"))
        except Exception:
            return False

    def reload_live(self, server: str) -> bool:
        return False

    def add_plain(self, server: str, cfg: Dict[str, Any]) -> Tuple[List[Tuple[str, str]], str]:
        raise self._unsupported()

    def failure_class(self, exc: BaseException) -> str:
        try:
            from hermes_cli.mcp_config import probe_failure_class  # type: ignore
            return str(probe_failure_class(exc))
        except Exception:
            resp = getattr(exc, "response", None)
            status = getattr(resp, "status_code", None)
            www = str(getattr(resp, "headers", {}).get("WWW-Authenticate", "") if resp is not None else "")
            return "auth_required" if status in (401, 403) and www.lower().startswith("bearer") else "connect_failed"

    def save_server(self, server: str, cfg: Dict[str, Any]) -> bool:
        raise self._unsupported()

    def remove_server(self, server: str) -> None:
        raise self._unsupported()

    def catalog(self) -> Tuple[List[Any], Dict[str, Any]]:
        return [], {}

    def catalog_entry(self, name: str) -> Any:
        return None

    def install_catalog(self, entry: Any, env: Dict[str, str]) -> None:
        raise Unsupported("this hermes build has no MCP catalog")


class Unavailable(Backend):
    """A hermes line was recognised but a piece Parley needs did not import."""

    name = "unavailable"

    def __init__(self, line: str, reason: str):
        self.line = line
        self.reason = f"{line}: {reason}"


def _save_mcp_server(server: str, cfg: Dict[str, Any]) -> bool:
    # Same name and contract on both lines (False = hermes rejected the entry).
    from hermes_cli.mcp_config import _save_mcp_server as save  # type: ignore
    return save(server, cfg) is not False


class _HermesWorker(Backend):
    """What both lines share: hermes' own OAuth worker and attempt table."""

    flows_module = ""

    @property
    def available(self) -> bool:
        return True

    def _flows(self) -> Any:
        return importlib.import_module(self.flows_module)

    def new_oauth_flow(self, *, flow_id: str, server: str, home: str, redirect_uri: str) -> Any:
        import dataclasses
        cls = self._flows().DashboardOAuthFlow
        kwargs: Dict[str, Any] = dict(flow_id=flow_id, server_name=server, hermes_home=home,
                                      redirect_uri=redirect_uri, reconnect_live=True)
        # 0.23 builds before 2026-11 require a `profile` field; pass it only where it exists.
        try:
            if "profile" in {f.name for f in dataclasses.fields(cls)}:
                kwargs["profile"] = None
        except TypeError:
            pass
        return cls(**kwargs)

    def exception_message(self, exc: BaseException) -> str:
        try:
            return self._flows().exception_message(exc)
        except Exception:
            return super().exception_message(exc)

    def save_server(self, server: str, cfg: Dict[str, Any]) -> bool:
        return _save_mcp_server(server, cfg)

    def prepare_oauth(self, dflow: Any, server: str) -> None:
        """Claim (home, server) in hermes' attempt table BEFORE the worker thread
        starts, as hermes' own ``start()`` does: a Remove (1.0's
        fence_server_mutation) or a newer attempt from any surface then cancels
        this one instead of racing it."""
        from tools.connectors import mcp_oauth as mo  # type: ignore
        guard_lock, active = getattr(mo, "_COMMIT_GUARD", None), getattr(mo, "_ACTIVE", None)
        if guard_lock is None or not isinstance(active, dict):
            logger.warning("[parley] integrations: hermes' OAuth attempt table is gone (_COMMIT_GUARD/_ACTIVE); "
                           "a concurrent remove cannot fence this sign-in")
            return
        key = (dflow.hermes_home, server)
        with guard_lock:
            older = active.get(key)
            active[key] = dflow
        if older is not None and older is not dflow and not getattr(older, "worker_done", True):
            dflow.inherited_backup = getattr(older, "backup", None)
            mo.cancel_attempt(older)

    def _release(self, dflow: Any, server: str) -> None:
        from tools.connectors import mcp_oauth as mo  # type: ignore
        guard_lock, active = getattr(mo, "_COMMIT_GUARD", None), getattr(mo, "_ACTIVE", None)
        if guard_lock is not None and isinstance(active, dict):
            with guard_lock:
                if active.get((dflow.hermes_home, server)) is dflow:
                    active.pop((dflow.hermes_home, server), None)

    def run_oauth(self, dflow: Any, server: str, cfg: Dict[str, Any]) -> None:
        try:
            from tools.connectors import mcp_oauth as mo  # type: ignore
            kwargs: Dict[str, Any] = {"flow": dflow}
            if "origin" in inspect.signature(mo.run_worker).parameters:
                kwargs["origin"] = "user"
            # reconnect_live=True: hermes reconnects a server it ALREADY runs (new token);
            # a server it has never run is registered afterwards by reload_live().
            mo.run_worker(dflow.hermes_home, server, cfg, True, **kwargs)
        except Exception as exc:   # failed before run_worker's own try/finally
            logger.exception("[parley] integrations: hermes' OAuth worker failed to start for '%s'", server)
            dflow.mark_error(guard.redact(self.exception_message(exc)))
        finally:
            self._release(dflow, server)
            if not getattr(dflow, "worker_done", True):
                dflow.mark_worker_done()

    def cancel_oauth(self, dflow: Any) -> bool:
        if getattr(dflow, "cancelled", False):
            return getattr(dflow, "committed", False)
        from tools.connectors.mcp_oauth import cancel_attempt  # type: ignore
        return bool(cancel_attempt(dflow))


# ── hermes ≤ 0.23 ─────────────────────────────────────────────────────────

class LegacyHermes(_HermesWorker):
    name = "hermes-0.23"
    flows_module = "tools.mcp_dashboard_oauth"
    REQUIRED: Sequence[Tuple[str, Sequence[str]]] = (
        ("tools.mcp_dashboard_oauth", ("DashboardOAuthFlow", "exception_message")),
        ("tools.connectors.mcp_oauth", ("run_worker", "cancel_attempt")),
        ("tools.mcp_oauth", ("HermesTokenStorage",)),
        ("tools.mcp_oauth_manager", ("get_manager",)),
        ("tools.mcp_tool_discovery", ("reconcile_mcp_servers_with_config", "register_mcp_servers")),
        ("hermes_cli.mcp_config", ("_save_mcp_server", "_remove_mcp_server", "_probe_single_server", "_get_mcp_servers")),
    )

    def tokens_present(self, server: str) -> bool:
        if not _safe_name(server):
            return False
        from tools.mcp_oauth import HermesTokenStorage  # type: ignore
        return bool(HermesTokenStorage(server).has_cached_tokens())

    def reload_live(self, server: str) -> bool:
        """Connect a server the gateway has never run (a fresh add or first
        sign-in); hermes' worker already reconnected one it runs."""
        try:
            from hermes_cli.mcp_config import _get_mcp_servers  # type: ignore
            from tools import mcp_tool_discovery as disc  # type: ignore
            clear = getattr(disc, "_clear_connect_failure", None)
            if callable(clear):
                clear(server)      # an explicit user action skips this server's connect backoff
            diff = disc.reconcile_mcp_servers_with_config() or {}
            if server in (diff.get("added") or []):
                return True
            ready = getattr(disc, "mcp_servers_ready", None)
            if callable(ready) and server in (ready() or []):
                return True     # already live: hermes' worker reconnected it
            cfg = (_get_mcp_servers() or {}).get(server)
            if not isinstance(cfg, dict) or cfg.get("enabled", True) is False:
                return False
            disc.register_mcp_servers({server: cfg})
            return True
        except Exception:
            logger.warning("[parley] integrations: live registration of '%s' failed", server, exc_info=True)
            return False

    def add_plain(self, server: str, cfg: Dict[str, Any]) -> Tuple[List[Tuple[str, str]], str]:
        from hermes_cli.mcp_config import _probe_single_server  # type: ignore
        from tools.mcp_oauth import login_connect_timeout, suppress_interactive_oauth  # type: ignore
        with suppress_interactive_oauth():
            tools = list(_probe_single_server(server, dict(cfg), connect_timeout=login_connect_timeout(cfg)))
        if not self.save_server(server, cfg):
            raise RuntimeError(f"'{server}' was rejected by hermes (suspicious configuration)")
        warning = "" if self.reload_live(server) else "saved, but the running agent has not loaded it yet (it retries on its own)"
        return tools, warning

    def remove_server(self, server: str) -> None:
        from hermes_cli.mcp_config import _remove_mcp_server  # type: ignore
        if not _remove_mcp_server(server):
            raise KeyError(server)
        # Tear the live connection down BEFORE deleting its tokens: a live session
        # that loses its token mid-flight re-runs discovery and writes metadata back.
        try:
            from tools import mcp_tool_discovery as disc  # type: ignore
            disc.reconcile_mcp_servers_with_config()
        except Exception:
            logger.warning("[parley] integrations: live teardown of '%s' failed", server, exc_info=True)
        problem = ""
        try:   # the manager evicts any cached provider AND deletes the token files
            from tools.mcp_oauth_manager import get_manager  # type: ignore
            get_manager().remove(server)
        except Exception as exc:
            logger.warning("[parley] integrations: token cleanup for '%s' failed", server, exc_info=True)
            problem = guard.redact(self.exception_message(exc))
        if self.tokens_present(server):
            raise CleanupIncomplete(f"its saved sign-in is still on disk ({problem or 'hermes did not delete it'})")

    def catalog(self) -> Tuple[List[Any], Dict[str, Any]]:
        try:
            from hermes_cli import mcp_catalog  # type: ignore
        except ImportError:
            logger.info("[parley] integrations: this hermes has no MCP catalog")
            return [], {}
        return list(mcp_catalog.list_catalog()), dict(mcp_catalog.installed_servers() or {})

    def catalog_entry(self, name: str) -> Any:
        try:
            from hermes_cli import mcp_catalog  # type: ignore
        except ImportError as e:
            raise Unsupported(f"this hermes build has no MCP catalog: {e}")
        return mcp_catalog.get_entry(name)

    def install_catalog(self, entry: Any, env: Dict[str, str]) -> None:
        from hermes_cli import mcp_catalog  # type: ignore
        mcp_catalog.install_entry(entry, enable=True, preloaded_env=env or None)
        self.reload_live(entry.name)


# ── hermes 1.0 ────────────────────────────────────────────────────────────

class Hermes1(_HermesWorker):
    name = "hermes-1.0"
    flows_module = "tools.mcp.auth.flows"
    REQUIRED: Sequence[Tuple[str, Sequence[str]]] = (
        ("tools.mcp.auth.flows", ("DashboardOAuthFlow", "exception_message")),
        ("tools.connectors.mcp_oauth", ("run_worker", "cancel_attempt")),
        ("tools.connectors.mcp_ops", ("probe_and_commit_plain_install", "remove_plain_server", "reconcile_and_register_server")),
        ("tools.mcp.auth.storage", ("HermesTokenStorage", "remove_oauth_tokens")),
        ("hermes_cli.mcp_config", ("_save_mcp_server", "_get_mcp_servers")),
    )

    def tokens_present(self, server: str) -> bool:
        if not _safe_name(server):
            return False
        from tools.mcp.auth.storage import HermesTokenStorage  # type: ignore
        return bool(HermesTokenStorage(server).has_cached_tokens())

    def reload_live(self, server: str) -> bool:
        """Reconcile the live set with config and register ``server`` if
        reconcile did not (hermes' worker already reconnected one it runs)."""
        try:
            from tools.connectors.mcp_ops import reconcile_and_register_server  # type: ignore
            return bool(reconcile_and_register_server(server))
        except Exception:
            logger.warning("[parley] integrations: live registration of '%s' failed", server, exc_info=True)
            return False

    def add_plain(self, server: str, cfg: Dict[str, Any]) -> Tuple[List[Tuple[str, str]], str]:
        from tools.connectors.mcp_ops import probe_and_commit_plain_install  # type: ignore
        out = probe_and_commit_plain_install(server, dict(cfg), {})
        warning = ""
        if not out.registered and not self.reload_live(server):
            warning = "saved, but the running agent has not loaded it yet: " + guard.redact(out.registration_error or "no reason given")
        return [(t, "") for t in out.probed_tools], warning

    def remove_server(self, server: str) -> None:
        from hermes_cli.mcp_config import _get_mcp_servers  # type: ignore
        if server not in (_get_mcp_servers() or {}):
            raise KeyError(server)
        from tools.connectors.mcp_ops import remove_plain_server  # type: ignore
        from tools.mcp.auth.storage import remove_oauth_tokens  # type: ignore
        remove_plain_server(server)    # fences any attempt, removes config, clears tokens, reconciles
        problem = ""
        try:
            # 1.0.7's remove_plain_server calls HermesTokenStorage.clear(), which does not
            # exist (its own try/except swallows that); the coordinator's remove() it calls
            # next deletes the files. Belt and braces, then verify.
            remove_oauth_tokens(server)
        except Exception as exc:
            logger.warning("[parley] integrations: token cleanup for '%s' failed", server, exc_info=True)
            problem = guard.redact(self.exception_message(exc))
        if self.tokens_present(server):
            raise CleanupIncomplete(f"its saved sign-in is still on disk ({problem or 'hermes did not delete it'})")


# ── selection ─────────────────────────────────────────────────────────────

def _probe_module(name: str, attrs: Sequence[str]) -> Optional[str]:
    """None when ``name`` imports and has ``attrs``; otherwise why not.
    'absent' when the module itself does not exist (that line is not installed)."""
    try:
        mod = importlib.import_module(name)
    except ModuleNotFoundError as e:
        if e.name and (name == e.name or name.startswith(e.name + ".")):
            return "absent"
        logger.warning("[parley] integrations: %s failed to import", name, exc_info=True)
        return f"{name} failed to import ({e})"
    except Exception as e:
        logger.warning("[parley] integrations: %s failed to import", name, exc_info=True)
        return f"{name} failed to import ({type(e).__name__}: {e})"
    missing = [a for a in attrs if not hasattr(mod, a)]
    if missing:
        return f"{name} has no {', '.join(missing)}"
    return None


def select() -> Backend:
    for cls, line in ((Hermes1, "hermes 1.0"), (LegacyHermes, "hermes 0.23")):
        marker, marker_attrs = cls.REQUIRED[0]
        why = _probe_module(marker, marker_attrs)
        if why == "absent":
            continue
        problems = [w for w in [why] + [_probe_module(m, a) for m, a in cls.REQUIRED[1:]] if w]
        problems = [p if p != "absent" else "a required module is missing" for p in problems]
        if problems:
            return Unavailable(line, "; ".join(problems))
        return cls()
    return Backend()


_lock = threading.Lock()
_selected: Optional[Backend] = None
_selected_at = 0.0
_pinned = False
REPROBE_S = 60.0


def current() -> Backend:
    global _selected, _selected_at
    with _lock:
        stale = _selected is not None and not _pinned and not _selected.available and time.time() - _selected_at > REPROBE_S
        if _selected is None or stale:
            _selected, _selected_at = select(), time.time()
            if _selected.available:
                logger.info("[parley] integrations: flow backend %s", _selected.name)
            else:
                logger.warning("[parley] integrations: sign-in flows unavailable — %s", _selected.reason)
        return _selected


def use(backend: Optional[Backend]) -> None:
    """Pin the backend (tests); None re-detects on next use."""
    global _selected, _pinned, _selected_at
    with _lock:
        _selected, _pinned, _selected_at = backend, backend is not None, time.time()
