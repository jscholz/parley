"""Version adapters for Settings › Integrations flows.

``parley_integration_flows`` owns ONE flow abstraction (the Flow document
Parley polls, the redirect through the proxy, the per-item actions). Every
line that names a hermes module lives here instead, one class per hermes
line, all with the same small surface:

    new_oauth_flow(flow_id, server, home, redirect_uri) -> DashboardOAuthFlow
    run_oauth(dflow, server, cfg)      # blocking (worker thread); settles dflow
    cancel_oauth(dflow)
    exception_message(exc) -> str
    reload_live(server) -> bool        # running gateway in step with config
    add_plain(server, cfg) -> tools    # probe without sign-in, save, reload
    failure_class(exc) -> str          # "auth_required" | "connect_failed" | …
    save_server(server, cfg) -> bool
    remove_server(server)              # config + tokens + live connection
    catalog() / catalog_entry(name) / install_catalog(entry, env)

``LegacyHermes`` — hermes ≤ 0.23.x: ``tools.mcp_dashboard_oauth`` (the
dashboard's callback bridge), ``tools.mcp_oauth`` / ``tools.mcp_oauth_manager``,
``tools.mcp_tool_loop`` / ``tools.mcp_tool_discovery``, ``hermes_cli.mcp_catalog``.
The OAuth worker is Parley's mirror of the 0.23 dashboard worker (proven
on the live box since 2026-10-26).

``Hermes1`` — hermes 1.0.x: ``tools.mcp.auth.flows.DashboardOAuthFlow`` and
hermes' own worker ``tools.connectors.mcp_oauth.run_worker`` (rollback,
commit fence, live reconnect), ``tools.connectors.mcp_ops`` for plain
installs and removal, ``tools.mcp.runtime`` / ``tools.mcp.manager`` for the
live reload. The redirect URI is ours: a ``DashboardOAuthFlow`` bound in
context makes hermes skip CIMD and its loopback listener and register the
client (DCR) with exactly this URI (tools/mcp/auth/flows.py
``_configure_callback_port``). The 1.0 MCP catalog is gone; there is no
replacement catalog of MCP servers (the plugin catalog installs code,
with a consent card) — ``catalog()`` is empty and Add offers the generic
"remote MCP server by URL" entry instead.

``current()`` picks by capability (which modules import), never by a
version string, and caches the answer; tests call ``use()``.
"""
from __future__ import annotations

import importlib
import inspect
import logging
import threading
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)


class Unsupported(RuntimeError):
    """This hermes build has no machinery for the requested operation."""


def _imports(name: str) -> bool:
    try:
        importlib.import_module(name)
        return True
    except Exception:
        return False


class Backend:
    """No usable hermes machinery: every flow answers 501, status/Test still work."""

    name = "none"

    def new_oauth_flow(self, *, flow_id: str, server: str, home: str, redirect_uri: str) -> Any:
        raise Unsupported("this hermes build has no MCP OAuth bridge")

    def run_oauth(self, dflow: Any, server: str, cfg: Dict[str, Any]) -> None:
        raise Unsupported("this hermes build has no MCP OAuth bridge")

    def cancel_oauth(self, dflow: Any) -> None:
        dflow.mark_error("Cancelled by user", cancelled=True)

    def exception_message(self, exc: BaseException) -> str:
        return str(exc) or type(exc).__name__

    def reload_live(self, server: str) -> bool:
        return False

    def add_plain(self, server: str, cfg: Dict[str, Any]) -> List[Tuple[str, str]]:
        raise Unsupported("this hermes build cannot add MCP servers")

    def failure_class(self, exc: BaseException) -> str:
        try:
            from hermes_cli.mcp_config import probe_failure_class  # type: ignore
            return str(probe_failure_class(exc))
        except Exception:
            status = getattr(getattr(exc, "response", None), "status_code", None)
            return "auth_required" if status in (401, 403) else "connect_failed"

    def save_server(self, server: str, cfg: Dict[str, Any]) -> bool:
        raise Unsupported("this hermes build cannot add MCP servers")

    def remove_server(self, server: str) -> None:
        raise Unsupported("this hermes build cannot remove MCP servers")

    def catalog(self) -> Tuple[List[Any], Dict[str, Any]]:
        return [], {}

    def catalog_entry(self, name: str) -> Any:
        return None

    def install_catalog(self, entry: Any, env: Dict[str, str]) -> None:
        raise Unsupported("this hermes build has no MCP catalog")


# ── hermes ≤ 0.23 ─────────────────────────────────────────────────────────

def _save_mcp_server(server: str, cfg: Dict[str, Any]) -> bool:
    # Same name and contract on both lines (1.0 returns False for a rejected entry).
    from hermes_cli.mcp_config import _save_mcp_server as save  # type: ignore
    return save(server, cfg) is not False


class LegacyHermes(Backend):
    name = "hermes-0.23"

    def save_server(self, server: str, cfg: Dict[str, Any]) -> bool:
        return _save_mcp_server(server, cfg)

    def new_oauth_flow(self, *, flow_id: str, server: str, home: str, redirect_uri: str) -> Any:
        import dataclasses
        from tools.mcp_dashboard_oauth import DashboardOAuthFlow  # type: ignore
        kwargs: Dict[str, Any] = dict(flow_id=flow_id, server_name=server, hermes_home=home,
                                      redirect_uri=redirect_uri, reconnect_live=True)
        # hermes dropped the required `profile` field in 2026-11; older builds
        # refuse to construct without it. Pass it only where it exists.
        if "profile" in {f.name for f in dataclasses.fields(DashboardOAuthFlow)}:
            kwargs["profile"] = None
        return DashboardOAuthFlow(**kwargs)

    def exception_message(self, exc: BaseException) -> str:
        try:
            from tools.mcp_dashboard_oauth import exception_message  # type: ignore
            return exception_message(exc)
        except Exception:
            return super().exception_message(exc)

    def run_oauth(self, dflow: Any, server: str, cfg: Dict[str, Any]) -> None:
        """Mirror of hermes' 0.23 dashboard worker (hermes_cli.web_server_mcp
        _run_dashboard_mcp_oauth) without profile/home overrides: we run inside
        the gateway, in its home. Tokens are backed up and restored on failure.
        Never raises; leaves ``dflow`` approved or in error."""
        try:
            from hermes_cli.mcp_config import _oauth_tokens_present, _probe_single_server, _save_mcp_server  # type: ignore
            from tools.mcp_dashboard_oauth import dashboard_oauth_flow  # type: ignore
            from tools.mcp_oauth import HermesTokenStorage, force_interactive_oauth, login_connect_timeout  # type: ignore
            from tools.mcp_oauth_manager import get_manager  # type: ignore
            with force_interactive_oauth(), dashboard_oauth_flow(dflow):
                manager = get_manager()
                storage = HermesTokenStorage(server)
                backup = storage.snapshot()
                previous = None
                try:
                    previous = manager.remove(server)
                    tools = _probe_single_server(server, cfg, connect_timeout=login_connect_timeout(cfg))
                    if not _oauth_tokens_present(server):
                        raise RuntimeError("The server responded, but no OAuth token was obtained — "
                                           "this provider may require a manually-registered OAuth client.")
                    _save_mcp_server(server, cfg)
                    dflow.tools = [{"name": t, "description": d} for t, d in tools]
                    dflow.mark_approved()
                except Exception:
                    storage.restore(backup, only_if_absent=True)
                    manager.restore_entry(server, previous)
                    raise
        except Exception as exc:
            msg = self.exception_message(exc)
            try:
                from tools.mcp_oauth import humanize_oauth_registration_error  # type: ignore
                msg = humanize_oauth_registration_error(server, exc, server_url=cfg.get("url")) or msg
            except Exception:
                pass
            dflow.mark_error(msg)

    def reload_live(self, server: str) -> bool:
        """Reconnect a live server (new token) or connect one the gateway has
        never seen (a fresh add) — `reconnect_mcp_server` alone is a no-op
        for the latter."""
        ok = False
        try:
            from tools.mcp_tool_loop import reconnect_mcp_server  # type: ignore
            ok = bool(reconnect_mcp_server(server))
        except Exception:
            logger.info("[parley] integrations: live reconnect of '%s' skipped", server, exc_info=True)
        try:
            from tools import mcp_tool_discovery as disc  # type: ignore
            clear = getattr(disc, "_clear_connect_failure", None)
            if callable(clear):
                clear(server)      # an explicit user action skips the connect backoff
            diff = disc.reconcile_mcp_servers_with_config() or {}
            ok = ok or server in (diff.get("added") or [])
        except Exception:
            logger.info("[parley] integrations: live reconcile for '%s' skipped", server, exc_info=True)
        return ok

    def add_plain(self, server: str, cfg: Dict[str, Any]) -> List[Tuple[str, str]]:
        from hermes_cli.mcp_config import _probe_single_server  # type: ignore
        from tools.mcp_oauth import login_connect_timeout, suppress_interactive_oauth  # type: ignore
        with suppress_interactive_oauth():
            tools = list(_probe_single_server(server, dict(cfg), connect_timeout=login_connect_timeout(cfg)))
        if not self.save_server(server, cfg):
            raise RuntimeError(f"'{server}' was rejected by hermes (suspicious configuration)")
        self.reload_live(server)
        return tools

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
            logger.info("[parley] integrations: live teardown of '%s' skipped", server, exc_info=True)
        try:   # the manager evicts any cached provider AND deletes the token files
            from tools.mcp_oauth_manager import get_manager  # type: ignore
            get_manager().remove(server)
        except Exception:
            logger.info("[parley] integrations: token cleanup for '%s' failed", server, exc_info=True)

    def catalog(self) -> Tuple[List[Any], Dict[str, Any]]:
        try:
            from hermes_cli import mcp_catalog  # type: ignore
            return list(mcp_catalog.list_catalog()), dict(mcp_catalog.installed_servers() or {})
        except Exception as e:
            logger.debug("[parley] mcp catalog unavailable: %s", e)
            return [], {}

    def catalog_entry(self, name: str) -> Any:
        try:
            from hermes_cli import mcp_catalog  # type: ignore
        except Exception as e:
            raise Unsupported(f"this hermes build has no MCP catalog: {e}")
        return mcp_catalog.get_entry(name)

    def install_catalog(self, entry: Any, env: Dict[str, str]) -> None:
        from hermes_cli import mcp_catalog  # type: ignore
        mcp_catalog.install_entry(entry, enable=True, preloaded_env=env or None)
        self.reload_live(entry.name)


# ── hermes 1.0 ────────────────────────────────────────────────────────────

class Hermes1(Backend):
    name = "hermes-1.0"

    def save_server(self, server: str, cfg: Dict[str, Any]) -> bool:
        return _save_mcp_server(server, cfg)

    def new_oauth_flow(self, *, flow_id: str, server: str, home: str, redirect_uri: str) -> Any:
        from tools.mcp.auth.flows import DashboardOAuthFlow  # type: ignore
        return DashboardOAuthFlow(flow_id=flow_id, server_name=server, hermes_home=home,
                                  redirect_uri=redirect_uri, reconnect_live=True)

    def exception_message(self, exc: BaseException) -> str:
        try:
            from tools.mcp.auth.flows import exception_message  # type: ignore
            return exception_message(exc)
        except Exception:
            return super().exception_message(exc)

    def run_oauth(self, dflow: Any, server: str, cfg: Dict[str, Any]) -> None:
        """hermes' own worker: snapshot + rollback through initialize, commit
        fence against a concurrent cancel/remove, live reconnect of a server
        the gateway already runs. It never raises and settles ``dflow``."""
        from tools.connectors import mcp_oauth as mo  # type: ignore
        key = (dflow.hermes_home, server)
        guard, active = getattr(mo, "_COMMIT_GUARD", None), getattr(mo, "_ACTIVE", None)
        if guard is not None and isinstance(active, dict):
            # Register like hermes' own `start()` does, so a remove (fence_server_mutation)
            # or a newer attempt from another surface cancels this one instead of racing it.
            with guard:
                older = active.get(key)
                active[key] = dflow
            if older is not None and older is not dflow and not getattr(older, "worker_done", True):
                dflow.inherited_backup = getattr(older, "backup", None)
                mo.cancel_attempt(older)
        kwargs: Dict[str, Any] = {"flow": dflow}
        if "origin" in inspect.signature(mo.run_worker).parameters:
            kwargs["origin"] = "user"
        try:
            mo.run_worker(dflow.hermes_home, server, cfg, True, **kwargs)
        except Exception as exc:   # run_worker catches its own; belt and braces
            dflow.mark_error(self.exception_message(exc))

    def cancel_oauth(self, dflow: Any) -> None:
        try:
            from tools.connectors.mcp_oauth import cancel_attempt  # type: ignore
        except Exception:
            return super().cancel_oauth(dflow)
        if not getattr(dflow, "cancelled", False):
            cancel_attempt(dflow)   # True = it had already committed; the sign-in stays

    def reload_live(self, server: str) -> bool:
        """Clear the connect backoff (an explicit user action), reconcile the
        live set with config and register ``server`` if reconcile did not."""
        try:
            from tools.mcp.manager import retry_mcp_connections_now  # type: ignore
            retry_mcp_connections_now()
        except Exception:
            logger.debug("[parley] integrations: retry_mcp_connections_now unavailable", exc_info=True)
        try:
            from tools.connectors.mcp_ops import reconcile_and_register_server  # type: ignore
            return bool(reconcile_and_register_server(server))
        except ImportError:
            pass
        except Exception:
            logger.info("[parley] integrations: live registration of '%s' failed", server, exc_info=True)
            return False
        try:
            from tools.mcp.runtime import reconcile_mcp_servers_with_config  # type: ignore
            diff = reconcile_mcp_servers_with_config() or {}
            return server in (diff.get("added") or [])
        except Exception:
            logger.info("[parley] integrations: live reconcile for '%s' skipped", server, exc_info=True)
            return False

    def add_plain(self, server: str, cfg: Dict[str, Any]) -> List[Tuple[str, str]]:
        from tools.connectors.mcp_ops import probe_and_commit_plain_install  # type: ignore
        out = probe_and_commit_plain_install(server, dict(cfg), {})
        if not out.registered:
            # Saved, but the live gateway did not pick it up yet; the housekeeping
            # reconcile retries. Try once more now.
            self.reload_live(server)
        return [(t, "") for t in out.probed_tools]

    def remove_server(self, server: str) -> None:
        from hermes_cli.mcp_config import _get_mcp_servers  # type: ignore
        if server not in (_get_mcp_servers() or {}):
            raise KeyError(server)
        from tools.connectors.mcp_ops import remove_plain_server  # type: ignore
        remove_plain_server(server)
        # hermes 1.0.7's remove_plain_server calls HermesTokenStorage.clear(), which
        # does not exist (its own try/except swallows it); the coordinator's remove()
        # it calls next deletes the token files. Make sure nothing is left behind.
        try:
            from tools.mcp.auth.storage import remove_oauth_tokens  # type: ignore
            remove_oauth_tokens(server)
        except Exception:
            logger.debug("[parley] integrations: token cleanup for '%s'", server, exc_info=True)


_lock = threading.Lock()
_selected: Optional[Backend] = None


def select() -> Backend:
    if _imports("tools.mcp.auth.flows") and _imports("tools.connectors.mcp_oauth"):
        return Hermes1()
    if _imports("tools.mcp_dashboard_oauth"):
        return LegacyHermes()
    return Backend()


def current() -> Backend:
    global _selected
    with _lock:
        if _selected is None:
            _selected = select()
            logger.info("[parley] integrations: flow backend %s", _selected.name)
        return _selected


def use(backend: Optional[Backend]) -> None:
    """Pin the backend (tests); None re-detects on next use."""
    global _selected
    with _lock:
        _selected = backend
