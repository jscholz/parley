"""Which MCP server addresses the agent may be pointed at, and the one
unauthenticated request Parley itself makes to them.

Policy (owner decision, 2026-12-25):

- ``https://`` for public addresses;
- plain ``http://`` only when EVERY address the name resolves to is loopback
  or private: 127/8, ::1, 10/8, 172.16/12, 192.168/16, 100.64/10 (CGNAT /
  tailnet), fc00::/7, and ``localhost`` / ``*.localhost`` names — local MCP
  servers are a legitimate use;
- never link-local / cloud metadata (169.254/16, fe80::/10, the
  ``metadata.google.internal`` family), unspecified, multicast, broadcast or
  reserved addresses, on any scheme; an IPv4-mapped IPv6 address is judged
  as the IPv4 address it carries;
- no ``user:pass@`` in the URL.

``check()`` resolves the name once and returns the addresses it judged;
``probe()`` connects to one of THOSE addresses (TLS still verifies the
certificate against the name), sends one JSON-RPC ``initialize`` without
credentials, never follows a redirect, reads only the status line and
headers, and gives up after a wall-clock deadline (a watchdog closes the
socket, so a server dripping one byte at a time cannot hold the worker).

What this does NOT cover: hermes' own MCP client (its probe, the live
connection, OAuth discovery and token requests) resolves the name again and
follows the SDK's redirect rules. Plain http is only accepted for names that
resolved to private addresses; for public names https means a later
re-resolution to an internal address fails TLS verification.
"""
from __future__ import annotations

import http.client
import ipaddress
import json
import socket
import ssl
import threading
import time
from dataclasses import dataclass
from typing import List, Optional, Tuple
from urllib.parse import urlsplit

PRIVATE_NETS = [ipaddress.ip_network(n) for n in (
    "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "::1/128", "fc00::/7")]
FORBIDDEN_NETS = [ipaddress.ip_network(n) for n in (
    "169.254.0.0/16", "fe80::/10", "0.0.0.0/8", "::/128", "224.0.0.0/4", "ff00::/8",
    "240.0.0.0/4", "255.255.255.255/32", "192.0.0.0/24", "198.18.0.0/15", "64:ff9b::/96", "2001:db8::/32")]
FORBIDDEN_NAMES = ("metadata.google.internal", "metadata", "metadata.goog", "instance-data", "instance-data.ec2.internal")
MAX_URL = 2000


class UrlRefused(ValueError):
    """The address is not allowed; the message is safe to show the user."""


@dataclass(frozen=True)
class Target:
    url: str
    scheme: str
    host: str               # the name as written (lower-cased), for Host/SNI
    port: int
    path: str               # path + query, for the request line
    addresses: Tuple[str, ...]
    private: bool           # every address is loopback/private


def _classify(ip: ipaddress._BaseAddress) -> str:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if any(ip in n for n in FORBIDDEN_NETS if n.version == ip.version):
        return "forbidden"
    if any(ip in n for n in PRIVATE_NETS if n.version == ip.version):
        return "private"
    if ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_reserved:
        return "forbidden"
    if ip.is_private or ip.is_loopback:
        return "forbidden"    # other special-purpose ranges: not a place to send the agent
    return "public"


def _resolve(host: str, port: int) -> List[str]:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise UrlRefused(f"cannot resolve {host}")
    out: List[str] = []
    for info in infos:
        addr = str(info[4][0]).split("%", 1)[0]
        if addr not in out:
            out.append(addr)
    if not out:
        raise UrlRefused(f"cannot resolve {host}")
    return out


def check(url: str, *, resolve=None) -> Target:
    resolve = resolve or _resolve
    url = (url or "").strip()
    if not url or len(url) > MAX_URL or any(c.isspace() or ord(c) < 32 for c in url):
        raise UrlRefused("that does not look like a URL")
    try:
        p = urlsplit(url)
        port = p.port
    except ValueError:
        raise UrlRefused("that does not look like a URL")
    if p.scheme not in ("https", "http") or not p.hostname:
        raise UrlRefused("the URL must start with https://")
    if p.username is not None or p.password is not None or "@" in p.netloc:
        raise UrlRefused("put credentials in a sign-in, not in the URL")
    host = p.hostname.lower().rstrip(".")
    if host in FORBIDDEN_NAMES or host.endswith(".metadata.google.internal"):
        raise UrlRefused("cloud metadata addresses are not allowed")
    port = port or (443 if p.scheme == "https" else 80)
    local_name = host == "localhost" or host.endswith(".localhost")
    try:
        literal = ipaddress.ip_address(host)
        addrs = [str(literal)]
    except ValueError:
        literal = None
        addrs = ["127.0.0.1", "::1"] if local_name else resolve(host, port)
    kinds = [_classify(ipaddress.ip_address(a)) for a in addrs]
    if "forbidden" in kinds:
        raise UrlRefused("link-local, metadata and reserved addresses are not allowed")
    private = all(k == "private" for k in kinds)
    if p.scheme == "http" and not private:
        raise UrlRefused("a public server must use https:// (plain http:// is only for local and private-network servers)")
    path = (p.path or "/") + (f"?{p.query}" if p.query else "")
    return Target(url=url, scheme=p.scheme, host=host, port=port, path=path, addresses=tuple(addrs), private=private)


def display(url: str) -> str:
    """The URL without query string, fragment or credentials — for reports and logs."""
    try:
        p = urlsplit(url or "")
        host = p.hostname or ""
        if ":" in host:
            host = f"[{host}]"
        netloc = host + (f":{p.port}" if p.port else "")
        return f"{p.scheme}://{netloc}{p.path}" if p.scheme else ""
    except ValueError:
        return "(unparseable URL)"


class _PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, address: str, host: str, port: int, timeout: float, context: ssl.SSLContext):
        super().__init__(host, port, timeout=timeout, context=context)
        self._address = address

    def connect(self) -> None:
        sock = socket.create_connection((self._address, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class _PinnedHTTP(http.client.HTTPConnection):
    def __init__(self, address: str, host: str, port: int, timeout: float):
        super().__init__(host, port, timeout=timeout)
        self._address = address

    def connect(self) -> None:
        self.sock = socket.create_connection((self._address, self.port), self.timeout)


@dataclass(frozen=True)
class ProbeResult:
    status: int             # 0 = no HTTP answer
    www_authenticate: str
    location: str
    error: str = ""

    @property
    def asks_for_oauth(self) -> bool:
        return self.status in (401, 403) and self.www_authenticate.strip().lower().startswith("bearer")

    @property
    def redirects(self) -> bool:
        return 300 <= self.status < 400


def probe(target: Target, *, deadline_s: float = 10.0, context: Optional[ssl.SSLContext] = None) -> ProbeResult:
    """One unauthenticated MCP ``initialize`` to a checked address. Never raises."""
    body = json.dumps({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "parley-probe", "version": "1"}}}).encode()
    end = time.monotonic() + deadline_s
    last = "no address answered"
    for address in target.addresses:
        remaining = end - time.monotonic()
        if remaining <= 0:
            break
        conn: http.client.HTTPConnection
        if target.scheme == "https":
            conn = _PinnedHTTPS(address, target.host, target.port, remaining, context or ssl.create_default_context())
        else:
            conn = _PinnedHTTP(address, target.host, target.port, remaining)
        fired = threading.Event()
        killer = threading.Timer(remaining, lambda c=conn: (fired.set(), _kill(c)))
        killer.daemon = True
        killer.start()
        try:
            conn.request("POST", target.path, body=body, headers={
                "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                "User-Agent": "parley-integrations-probe"})
            resp = conn.getresponse()
            if fired.is_set():           # headers cut off by the deadline: not an answer
                last = "timed out"
                continue
            return ProbeResult(resp.status, str(resp.getheader("WWW-Authenticate") or "")[:2000],
                               str(resp.getheader("Location") or "")[:2000])
        except Exception as e:   # noqa: BLE001 — any failure is "no answer from this address"
            last = "timed out" if fired.is_set() else type(e).__name__
        finally:
            killer.cancel()
            _kill(conn)
    return ProbeResult(0, "", "", error=last if time.monotonic() < end else "timed out")


def _kill(conn: http.client.HTTPConnection) -> None:
    try:
        if conn.sock is not None:
            try:
                conn.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        conn.close()
    except Exception:
        pass


import re  # noqa: E402

_REDACT = [
    (re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}"), r"\1 [redacted]"),
    (re.compile(r"(?i)(\"?(?:access_token|refresh_token|id_token|client_secret|code_verifier|password|api[_-]?key)\"?\s*[:=]\s*\"?)[^\"&\s,}]+"), r"\1[redacted]"),
    (re.compile(r"(?i)\b((?:code|state|token|key|secret|sig|signature)=)[^&\s\"'#]+"), r"\1[redacted]"),
    (re.compile(r"(https?://[^\s?#\"'<>]+)\?[^\s\"'<>]*"), r"\1?[redacted]"),
]


def redact(text: str) -> str:
    """Strip credentials from free text (exception messages, reports) before it
    is stored on a flow, in the probe cache or in a log line."""
    out = str(text or "")
    for rx, sub in _REDACT:
        out = rx.sub(sub, out)
    return out
