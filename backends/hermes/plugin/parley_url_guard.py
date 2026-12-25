"""Which MCP server addresses the agent may be pointed at, and the one
unauthenticated request Parley itself makes to them.

Policy (owner decisions, 2026-12-25):

- ``https://`` for every host NAME, whatever it resolves to (a public name,
  or an internal one with a certificate);
- plain ``http://`` ONLY for an IP literal in a loopback / private range
  (127/8, ::1, 10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) or for
  ``localhost`` / ``*.localhost``. No other name may use http, so no DNS
  answer can steer a plain-http request anywhere — the rebinding path is gone;
- forbidden on any scheme: link-local and cloud metadata (169.254/16,
  fe80::/10, fec0::/10, fd00:ec2::254, 100.100.100.200, the
  metadata.google.internal family), unspecified, multicast, reserved and
  documentation ranges, IPv6 transition forms that carry an IPv4 address
  (mapped, compatible, 6to4, Teredo, NAT64 — judged by what they carry, and
  never public), numeric IPv4 spellings other than the dotted quad
  (``2852039166``, ``0xa9fea9fe``, ``0251.…``), a zone id (``%``),
  credentials in the URL, and port 0;
- "public" is an ALLOW rule: a global IPv4 address, or a global IPv6 unicast
  address in 2000::/3 — anything not explicitly private or public is refused.

``check()`` resolves a name once and returns the addresses it judged
(names: every address must be public or private, never forbidden);
``check_static()`` applies every rule that needs no DNS (used to label saved
servers on the pane). ``probe()`` connects to one of the checked addresses
(TLS verifies the certificate against the name), sends one JSON-RPC
``initialize`` without credentials, never follows a redirect, reads only the
status line and headers, and gives up at a wall-clock deadline or when the
caller aborts (a watchdog closes the socket).

Not covered (would need a hermes patch): hermes' own MCP client resolves the
name again and follows the SDK's redirect and resource-metadata links. With
names restricted to https, a re-resolution to an internal address fails TLS
verification; plain http never involves DNS at all.
"""
from __future__ import annotations

import http.client
import ipaddress
import json
import re
import socket
import ssl
import threading
import time
from dataclasses import dataclass
from typing import List, Optional, Tuple
from urllib.parse import urlsplit

_N = ipaddress.ip_network
PRIVATE_NETS = [_N(n) for n in ("127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
                                "::1/128", "fc00::/7")]
# Inside the private ranges, but metadata services: never.
FORBIDDEN_NETS = [_N(n) for n in ("100.100.100.200/32", "fd00:ec2::254/128", "169.254.0.0/16", "fe80::/10", "fec0::/10")]
# IPv6 forms that embed an IPv4 address: judged by what they carry and never "public".
_EMBEDS_V4 = [_N(n) for n in ("::/96", "::ffff:0:0/96", "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "2001::/32")]
_GLOBAL_V6 = _N("2000::/3")
FORBIDDEN_NAMES = ("metadata.google.internal", "metadata", "metadata.goog", "instance-data", "instance-data.ec2.internal")
_DOTTED_QUAD = re.compile(r"^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$")
_NUMERICISH = re.compile(r"^(0x[0-9a-f]*|\d+)(\.(0x[0-9a-f]*|\d+)){0,3}\.?$", re.I)
MAX_URL = 2000


class UrlRefused(ValueError):
    """The address is not allowed; the message is safe to show the user."""


class Unresolvable(UrlRefused):
    """The name does not resolve (not a policy verdict)."""


@dataclass(frozen=True)
class Target:
    url: str
    scheme: str
    host: str               # the name as written (lower-cased), for Host/SNI
    port: int
    path: str               # path + query, for the request line
    addresses: Tuple[str, ...]
    private: bool           # every address is loopback/private


def classify(ip: "ipaddress._BaseAddress") -> str:
    """'private' | 'public' | 'forbidden' — public by an explicit allow rule."""
    if any(ip in n for n in FORBIDDEN_NETS if n.version == ip.version):
        return "forbidden"
    if isinstance(ip, ipaddress.IPv6Address):
        if ip == ipaddress.IPv6Address("::1"):
            return "private"
        if any(ip in n for n in _EMBEDS_V4):
            carried = ip.ipv4_mapped or ip.sixtofour or (ip.teredo[1] if ip.teredo else None) \
                or ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
            inner = classify(carried) if carried is not None and int(carried) else "forbidden"
            return "private" if inner == "private" and ip.ipv4_mapped is not None else "forbidden"
        if ip in _N("fc00::/7"):
            return "private"
        if ip in _GLOBAL_V6 and ip.is_global and not ip.is_multicast:
            return "public"
        return "forbidden"
    if any(ip in n for n in PRIVATE_NETS if n.version == 4):
        return "private"
    if ip.is_global and not ip.is_multicast and not ip.is_reserved:
        return "public"
    return "forbidden"


def _resolve(host: str, port: int) -> List[str]:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise Unresolvable(f"cannot resolve {host}")
    out: List[str] = []
    for info in infos:
        addr = str(info[4][0])
        if "%" in addr:
            raise UrlRefused("link-local, metadata and reserved addresses are not allowed")
        if addr not in out:
            out.append(addr)
    if not out:
        raise Unresolvable(f"cannot resolve {host}")
    return out


def _parse(url: str):
    url = (url or "").strip(" ")
    if not url or len(url) > MAX_URL or any(c.isspace() or ord(c) < 32 or c == "\\" for c in url):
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
    if "%" in p.netloc:
        raise UrlRefused("an address with a zone id is not allowed")
    if port == 0:
        raise UrlRefused("port 0 is not allowed")
    host = p.hostname.lower().rstrip(".")
    if host in FORBIDDEN_NAMES or host.endswith(".metadata.google.internal"):
        raise UrlRefused("cloud metadata addresses are not allowed")
    literal = None
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        if _NUMERICISH.match(host):
            raise UrlRefused("write an IP address as a dotted quad (numeric forms are not allowed)")
    if isinstance(literal, ipaddress.IPv4Address) and not _DOTTED_QUAD.match(host):
        raise UrlRefused("write an IP address as a dotted quad (numeric forms are not allowed)")
    local_name = host == "localhost" or host.endswith(".localhost")
    return url, p, host, port or (443 if p.scheme == "https" else 80), literal, local_name


def check_static(url: str) -> None:
    """Every rule that needs no DNS (names are checked again, resolved, at use)."""
    _url, p, host, _port, literal, local_name = _parse(url)
    if literal is not None:
        kind = classify(literal)
        if kind == "forbidden":
            raise UrlRefused("link-local, metadata and reserved addresses are not allowed")
        if p.scheme == "http" and kind != "private":
            raise UrlRefused("address not allowed: use https or an IP address (plain http:// is only for private-network IP addresses and localhost)")
    elif p.scheme == "http" and not local_name:
        raise UrlRefused("address not allowed: use https or an IP address (plain http:// is only for private-network IP addresses and localhost)")


def check(url: str, *, resolve=None) -> Target:
    resolve = resolve or _resolve
    check_static(url)
    url, p, host, port, literal, local_name = _parse(url)
    if literal is not None:
        addrs = [str(literal)]
    elif local_name:
        addrs = ["127.0.0.1", "::1"]
    else:
        addrs = resolve(host, port)
    kinds = [classify(ipaddress.ip_address(a)) for a in addrs]
    if "forbidden" in kinds:
        raise UrlRefused("link-local, metadata and reserved addresses are not allowed")
    path = (p.path or "/") + (f"?{p.query}" if p.query else "")
    return Target(url=url, scheme=p.scheme, host=host, port=port, path=path, addresses=tuple(addrs),
                  private=all(k == "private" for k in kinds))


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
        self.sock = sock          # visible to the watchdog during the TLS handshake too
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


def probe(target: Target, *, deadline_s: float = 10.0, context: Optional[ssl.SSLContext] = None,
          abort: Optional[threading.Event] = None) -> ProbeResult:
    """One unauthenticated MCP ``initialize`` to a checked address. Never raises."""
    body = json.dumps({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "parley-probe", "version": "1"}}}).encode()
    end = time.monotonic() + deadline_s
    last = "no address answered"
    for address in target.addresses:
        remaining = end - time.monotonic()
        if remaining <= 0 or (abort is not None and abort.is_set()):
            break
        conn: http.client.HTTPConnection
        if target.scheme == "https":
            conn = _PinnedHTTPS(address, target.host, target.port, remaining, context or ssl.create_default_context())
        else:
            conn = _PinnedHTTP(address, target.host, target.port, remaining)
        fired, finished = threading.Event(), threading.Event()

        def watchdog(c=conn, until=time.monotonic() + remaining):
            while not finished.wait(0.05):
                if time.monotonic() >= until or (abort is not None and abort.is_set()):
                    fired.set()
                    _kill(c)
                    return
        killer = threading.Thread(target=watchdog, daemon=True, name="parley-probe-watchdog")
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
            finished.set()
            _kill(conn)
    if abort is not None and abort.is_set():
        return ProbeResult(0, "", "", error="cancelled")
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
    (re.compile(r"(?i)([\"']?(?:access_token|refresh_token|id_token|client_secret|code_verifier|password|api[_-]?key)[\"']?\s*[:=]\s*[\"']?)[^\"'&\s,}]+"), r"\1[redacted]"),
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


def browser_url(url: Optional[str]) -> Optional[str]:
    """A URL the user's browser (or the native shell) may be sent to: https, or
    http on a loopback host. Printable ASCII only — no backslash, no
    credentials, no zone id — so Python's and the browser's URL parsers cannot
    disagree about the host (``http://evil.example\\@127.0.0.1/``)."""
    if not url or len(url) > 8000 or any(not (0x21 <= ord(c) <= 0x7E) or c == "\\" for c in url):
        return None
    try:
        p = urlsplit(url)
        p.port
    except ValueError:
        return None
    if not p.hostname or "@" in p.netloc or "%" in p.netloc:
        return None
    if p.scheme == "https":
        return url
    h = p.hostname.lower()
    if p.scheme == "http" and (h == "localhost" or h.endswith(".localhost") or h == "::1"
                               or (_DOTTED_QUAD.match(h) and h.startswith("127."))):
        return url
    return None
