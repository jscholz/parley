"""The ONE way Parley writes Hermes' config.

Every Parley settings write goes through here so all of them:

* serialise on Hermes' own ``config_backend.CONFIG_MUTATION_LOCK`` (the lock
  Hermes' dashboard and profile writers hold across load → mutate → save),
  taken OUTSIDE ``config._CONFIG_LOCK`` as Hermes orders them;
* go through Hermes' config backend (``write_config_keys``): comment-
  preserving, symlink-preserving (``~/.hermes/config.yaml`` is often a link
  into an ops repo), file mode kept and world bits dropped, and a remote
  backend gets the keys as one compare-and-swap patch;
* refuse cleanly on a managed install, a read-only file or a backend lock,
  with a status and a message the settings row can show (403 / 409).

Callers run in a worker thread (aiohttp executor) — never on the gateway
loop — and nothing here is held across an ``await``.
"""
from __future__ import annotations

import errno
import threading
from typing import Any, Dict, Mapping

# Only for a Hermes without config_backend (older trees): still one lock for
# every Parley writer.
_FALLBACK_LOCK = threading.RLock()


def _mutation_lock():
    try:
        from hermes_cli.config_backend import CONFIG_MUTATION_LOCK
        return CONFIG_MUTATION_LOCK
    except ImportError:
        return _FALLBACK_LOCK


class ConfigWriteRefused(Exception):
    """Hermes' config cannot be written here: ``status`` (403/409) + message."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _refusal(exc: BaseException) -> ConfigWriteRefused | None:
    try:
        from hermes_cli.config_backend import ConfigLockedError
        if isinstance(exc, ConfigLockedError):
            return ConfigWriteRefused(409, f"Hermes' config backend has this setting locked: {exc}")
    except ImportError:
        pass
    if isinstance(exc, PermissionError) or (isinstance(exc, OSError) and exc.errno in (errno.EROFS, errno.EACCES, errno.EPERM)):
        return ConfigWriteRefused(403, "Hermes' config file is read-only here, so this setting cannot be changed from Parley.")
    return None


def _guard() -> None:
    import hermes_cli.config as hermes_config
    if getattr(hermes_config, "is_managed", lambda: False)():
        raise ConfigWriteRefused(403, "Hermes' configuration is managed by the system package on this machine; "
                                      "change it there.")


def write_keys(updates: Mapping[str, Any]) -> None:
    """Set dotted keys (``None`` removes one) as one grouped write, in order.

    For the file backend Hermes applies them key by key; holding
    ``_CONFIG_LOCK`` for those few milliseconds means no reader in this
    process (a cron tick, a cache miss) sees half of a group."""
    _guard()
    from hermes_cli.config import _CONFIG_LOCK, get_config_path
    try:
        from hermes_cli.config_backend import write_config_keys
    except ImportError:
        write_config_keys = None
    try:
        with _mutation_lock(), _CONFIG_LOCK:
            if write_config_keys is not None:
                write_config_keys(get_config_path(), dict(updates))
            else:
                from utils import atomic_roundtrip_yaml_update
                for key, value in updates.items():
                    atomic_roundtrip_yaml_update(get_config_path(), key, value)
    except ConfigWriteRefused:
        raise
    except Exception as exc:
        refused = _refusal(exc)
        if refused:
            raise refused from exc
        raise


def write_document(cfg: Dict[str, Any]) -> None:
    """Whole-document save (``save_config``) for the writers that still
    rewrite the model block wholesale — same lock and refusals."""
    _guard()
    from hermes_cli.config import save_config
    try:
        with _mutation_lock():
            save_config(cfg)
    except Exception as exc:
        refused = _refusal(exc)
        if refused:
            raise refused from exc
        raise
