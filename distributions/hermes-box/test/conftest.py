"""Sandbox for the box's tool tests: nothing they run may reach a service on this machine.

2026-12-31: a host-side run of test_backup_rclone.py let the backup tool's "Backups are
failing" push go to its then-default http://127.0.0.1:8645 — on that host, a live
gateway — and it reached real phones. So, for every test:

* the push target and token variables are removed (the tool then never pushes), and
* any TCP connect from this process to a port this process did not bind itself fails
  the test (a test that needs a server starts its own on port 0 first).

Subprocesses (restic, rclone) are not covered by the socket guard; the tests that run
rclone with a network path give it a proxy they started themselves.
"""
import socket

import pytest

_SCRUB = ("PARLEY_PLATFORM_URL", "PARLEY_PLATFORM_PORT", "PARLEY_PLATFORM_TOKEN")
_bound_ports = set()
_real_bind = socket.socket.bind
_real_connect = socket.socket.connect
_real_connect_ex = socket.socket.connect_ex


def _record_bind(self, address):
    _real_bind(self, address)
    if self.family in (socket.AF_INET, socket.AF_INET6):
        _bound_ports.add(self.getsockname()[1])


def _check(self, address):
    if self.family in (socket.AF_INET, socket.AF_INET6):
        port = address[1]
        if port not in _bound_ports:
            raise AssertionError(f"test sandbox: refused a connection to {address[0]}:{port}, "
                                 "a port this test did not open (live service?)")


def _guarded_connect(self, address):
    _check(self, address)
    return _real_connect(self, address)


def _guarded_connect_ex(self, address):
    _check(self, address)
    return _real_connect_ex(self, address)


@pytest.fixture(autouse=True)
def sandbox(monkeypatch):
    for k in _SCRUB:
        monkeypatch.delenv(k, raising=False)
    _bound_ports.clear()
    monkeypatch.setattr(socket.socket, "bind", _record_bind)
    monkeypatch.setattr(socket.socket, "connect", _guarded_connect)
    monkeypatch.setattr(socket.socket, "connect_ex", _guarded_connect_ex)
    yield
