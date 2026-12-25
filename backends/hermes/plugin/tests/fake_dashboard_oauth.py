"""A stdlib stand-in for hermes' ``DashboardOAuthFlow`` (the callback bridge
both hermes lines share: tools.mcp_dashboard_oauth in 0.23, tools.mcp.auth.flows
in 1.0). Same public surface the Parley flows touch; used where the real class
cannot be loaded without the rest of hermes."""
from __future__ import annotations

import asyncio
import contextvars
import secrets
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Optional
from urllib.parse import parse_qs, urlparse


def exception_message(exc: BaseException) -> str:
    return str(exc) or type(exc).__name__


@dataclass
class DashboardOAuthFlow:
    flow_id: str
    server_name: str
    hermes_home: str
    redirect_uri: str
    reconnect_live: bool = False
    persist_config: bool = True
    created_at: float = field(default_factory=time.time)
    status: str = "starting"
    authorization_url: Optional[str] = None
    error: Optional[str] = None
    tools: list = field(default_factory=list)
    discovery_error: str = ""
    cancelled: bool = field(default=False, init=False)
    expected_state: Optional[str] = field(default=None, init=False)
    _callback: Any = field(default=None, init=False, repr=False)
    _callback_error: Optional[str] = field(default=None, init=False, repr=False)
    _auth_ready: threading.Event = field(default_factory=threading.Event, init=False, repr=False)
    _cb_ready: threading.Event = field(default_factory=threading.Event, init=False, repr=False)
    _done: threading.Event = field(default_factory=threading.Event, init=False, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False)

    async def publish_authorization_url(self, url: str) -> None:
        state = parse_qs(urlparse(url).query).get("state", [None])[0]
        if not state:
            raise ValueError("OAuth authorization URL did not include state")
        with self._lock:
            if self.cancelled:
                raise RuntimeError("cancelled by user")
            self.expected_state, self.authorization_url, self.status = state, url, "authorization_required"
            self._auth_ready.set()

    async def wait_for_authorization_url(self, timeout: float = 30.0) -> str:
        if not await asyncio.to_thread(self._auth_ready.wait, timeout):
            raise TimeoutError("Timed out waiting for MCP authorization URL")
        if not self.authorization_url:
            raise RuntimeError(self.error or "MCP OAuth flow ended before authorization")
        return self.authorization_url

    def deliver_callback(self, *, code, state, error, iss=None) -> None:
        with self._lock:
            if self._cb_ready.is_set():
                raise ValueError("OAuth callback already received")
            if self.expected_state is None or state is None or not secrets.compare_digest(self.expected_state, state):
                raise ValueError("OAuth callback state mismatch")
            if error:
                self._callback_error = error
            elif code:
                self._callback = (code, state, iss)
            else:
                self._callback_error = "OAuth callback did not include code or error"
            self._cb_ready.set()

    async def wait_for_callback(self, timeout: float = 300.0):
        if not await asyncio.to_thread(self._cb_ready.wait, timeout):
            raise TimeoutError("Timed out waiting for MCP OAuth callback")
        if self._callback_error:
            raise RuntimeError(f"OAuth authorization failed: {self._callback_error}")
        return self._callback

    def mark_approved(self) -> None:
        with self._lock:
            if self.status == "error":
                raise RuntimeError("OAuth flow already ended")
            self.status, self.error = "approved", None

    def mark_error(self, error: str, *, cancelled: bool = False) -> None:
        with self._lock:
            self.cancelled = self.cancelled or cancelled
            if self.status in {"approved", "error"}:
                return
            self.status, self.error = "error", error or "failed"
            if self._callback is None and self._callback_error is None:
                self._callback_error = self.error
            self._auth_ready.set()
            self._cb_ready.set()

    def snapshot(self) -> dict:
        with self._lock:
            return {"flow_id": self.flow_id, "server_name": self.server_name, "status": self.status,
                    "authorization_url": self.authorization_url, "error": self.error}

    def mark_worker_done(self) -> None:
        self._done.set()

    @property
    def worker_done(self) -> bool:
        return self._done.is_set()


_current: contextvars.ContextVar = contextvars.ContextVar("fake_dashboard_flow", default=None)


@contextmanager
def dashboard_oauth_flow(flow):
    tok = _current.set(flow)
    try:
        yield
    finally:
        _current.reset(tok)


def get_dashboard_oauth_flow():
    return _current.get()
