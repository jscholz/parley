"""Keep a bench call's Parley-bound writes inside the bench process.

A saved call (liveCallSave "text") writes outward: the capture and its
transcript lines (LiveRecorder), chat rows and the hand-over request
(AgentTurns). Every one of those goes to the call's proxy URL, and both
classes fall back to the live proxy (127.0.0.1:3001) when none is set.
The bench points the proxy URL at its own in-process server (StubProxy)
and installs a connect guard: every outbound TCP connection the process
opens is logged, and one to a loopback port that is not explicitly
allowed (Sage, the bench server, the relay decider) or to a live proxy
port on any host is refused before a packet is sent. ``verify`` refuses
to start the call unless the proxy URL is the stub and the guard is
demonstrably in place.
"""
import asyncio
import ipaddress
import socket
import time
import urllib.parse
from asyncio import base_events
from dataclasses import dataclass, field

# The live Parley proxy. Never a destination, on any host.
LIVE_PROXY_PORTS = frozenset({3001})


class IsolationError(RuntimeError):
    """The bench cannot prove that the call's writes stay in the process."""


def endpoint(url):
    """(host, port) of an http(s)/ws(s) URL, port defaulted by scheme."""
    parts = urllib.parse.urlsplit(url or "")
    if not parts.hostname:
        raise IsolationError(f"no host in {url!r}")
    port = parts.port or {"http": 80, "ws": 80, "https": 443, "wss": 443}.get(parts.scheme)
    if port is None:
        raise IsolationError(f"no port in {url!r}")
    return parts.hostname.lower(), port


def loopback(host):
    if host in ("localhost", "localhost.localdomain", ""):
        return True
    try:
        address = ipaddress.ip_address(host.split("%")[0])
    except ValueError:
        return False
    return address.is_loopback or address.is_unspecified


@dataclass
class Destinations:
    """Which outbound TCP connections the bench process may open."""
    local_ports: set = field(default_factory=set)   # allowed on loopback
    forbidden_ports: frozenset = LIVE_PROXY_PORTS  # refused on every host
    log: list = field(default_factory=list)
    origin: float = field(default_factory=time.monotonic)

    def allow(self, url):
        host, port = endpoint(url)
        if port in self.forbidden_ports:
            raise IsolationError(f"{url} is a live proxy port")
        if loopback(host):
            self.local_ports.add(port)

    def verdict(self, host, port):
        """'allow' or a reason to refuse. Pure."""
        host = str(host).lower()
        if port in self.forbidden_ports:
            return f"live proxy port {port}"
        if loopback(host) and port not in self.local_ports:
            return f"loopback port {port} is not a bench destination"
        return "allow"

    def check(self, host, port, via):
        verdict = self.verdict(host, port)
        self.log.append(dict(t=round(time.monotonic() - self.origin, 3), host=str(host), port=port, via=via,
                             verdict=verdict))
        if verdict != "allow":
            raise IsolationError(f"refused connection to {host}:{port} ({verdict})")

    def summary(self):
        seen = {}
        for e in self.log:
            key = (e["host"], e["port"], e["verdict"])
            seen[key] = seen.get(key, 0) + 1
        return [dict(host=h, port=p, verdict=v, count=n) for (h, p, v), n in sorted(seen.items(), key=str)]


def install(stack, destinations, loop_type=None):
    """Guard the running loop's TCP connects (aiohttp, websockets and httpx
    all open theirs through create_connection or sock_connect)."""
    from unittest.mock import patch
    cls = loop_type or type(asyncio.get_running_loop())
    if not issubclass(cls, base_events.BaseEventLoop):
        raise IsolationError(f"cannot guard connections on {cls.__name__}")
    create, sock_connect = cls.create_connection, cls.sock_connect

    async def guarded_create(loop, protocol_factory, host=None, port=None, *args, **kwargs):
        if kwargs.get("sock") is None and host is not None:
            destinations.check(host, port, "create_connection")
        return await create(loop, protocol_factory, host, port, *args, **kwargs)

    async def guarded_sock_connect(loop, sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6) and sock.type == socket.SOCK_STREAM:
            destinations.check(address[0], address[1], "sock_connect")
        return await sock_connect(loop, sock, address)

    guarded_create._bench_guard = guarded_sock_connect._bench_guard = destinations
    stack.enter_context(patch.object(cls, "create_connection", guarded_create))
    stack.enter_context(patch.object(cls, "sock_connect", guarded_sock_connect))


def check_proxy_base(base, stub_base, destinations):
    """The call's proxy URL must be the in-process stub, on an allowed loopback port."""
    if not base or base.rstrip("/") != (stub_base or "").rstrip("/"):
        raise IsolationError(f"the call's proxy URL {base!r} is not the bench stub {stub_base!r}")
    host, port = endpoint(base)
    if not loopback(host) or destinations.verdict(host, port) != "allow":
        raise IsolationError(f"the bench stub {base!r} is not an allowed loopback destination")


async def probe_refused(destinations, port=3001):
    """Prove the guard is live: a connect to the live proxy must be refused
    by the guard itself (it raises before any packet is sent)."""
    loop = asyncio.get_running_loop()
    # Never probe unguarded: that would open a real connection to the live proxy.
    for name in ("create_connection", "sock_connect"):
        if getattr(getattr(type(loop), name), "_bench_guard", None) is not destinations:
            raise IsolationError(f"the connect guard is not installed on {type(loop).__name__}.{name}")
    before = len(destinations.log)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setblocking(False)
    try:
        await loop.sock_connect(sock, ("127.0.0.1", port))
    except IsolationError:
        pass
    else:
        raise IsolationError("the connect guard let a live proxy connection through")
    finally:
        sock.close()
    if len(destinations.log) != before + 1 or destinations.log[-1]["verdict"] == "allow":
        raise IsolationError("the connect guard is not installed")
    destinations.log[-1]["probe"] = True


async def verify(base, stub_base, destinations, stub_ok):
    """Refuse to start unless every Parley-bound write provably stays in the process."""
    check_proxy_base(base, stub_base, destinations)
    await probe_refused(destinations)
    if not await stub_ok():
        raise IsolationError("the bench stub did not answer on the call's proxy URL")
