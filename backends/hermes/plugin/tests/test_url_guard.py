"""parley_url_guard: the address policy as a table, the browser-URL rule, redaction,
and the access-log / client-log hygiene."""
from __future__ import annotations

import ipaddress
import logging

import pytest

from .. import parley_url_guard as guard

ALLOW, DENY = True, False

# (url, allowed) — checked without DNS (check_static), the rule set the pane and
# Add apply first; names over https are additionally resolved at use.
TABLE = [
    # plain http: only private/loopback IP literals and localhost names
    ("http://127.0.0.1:9000/mcp", ALLOW), ("http://[::1]:5/", ALLOW), ("http://localhost:9/m", ALLOW),
    ("http://a.localhost/m", ALLOW), ("http://10.1.2.3/", ALLOW), ("http://192.168.1.20:8080/mcp", ALLOW),
    ("http://100.64.3.4/", ALLOW), ("http://[fd12::1]/", ALLOW), ("http://[::ffff:10.1.2.3]/", ALLOW),
    ("http://rebind.example/mcp", DENY), ("http://nas.lan/mcp", DENY), ("http://8.8.8.8/", DENY),
    ("http://[2606:4700::1111]/", DENY),
    # https: names, public literals
    ("https://mcp.attio.com/mcp", ALLOW), ("https://8.8.8.8/mcp", ALLOW), ("https://[2606:4700::1111]/", ALLOW),
    ("https://nas.lan/mcp", ALLOW),
    # metadata / link-local, any scheme
    ("http://169.254.169.254/latest/meta-data/", DENY), ("https://169.254.169.254/", DENY),
    ("http://[fd00:ec2::254]/latest/meta-data/", DENY), ("https://[fd00:ec2::254]/", DENY),
    ("http://100.100.100.200/latest/meta-data/", DENY), ("http://[fe80::1]/mcp", DENY), ("https://[fec0::1]/mcp", DENY),
    ("https://metadata.google.internal/", DENY), ("https://metadata.google.internal./", DENY),
    ("https://x.metadata.google.internal/", DENY),
    # transition forms carrying a forbidden (or any public) IPv4
    ("http://[::ffff:169.254.169.254]/", DENY), ("http://[::169.254.169.254]/", DENY), ("https://[::8.8.8.8]/", DENY),
    ("https://[64:ff9b::a9fe:a9fe]/", DENY), ("https://[2002:a9fe:a9fe::1]/", DENY),
    ("https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/", DENY),
    # unspecified, multicast, reserved, documentation
    ("http://0.0.0.0/", DENY), ("http://[::]/", DENY), ("http://224.0.0.1/", DENY), ("https://[ff02::1]/", DENY),
    ("https://240.0.0.1/", DENY), ("https://255.255.255.255/", DENY), ("https://[2001:db8::1]/", DENY),
    ("https://192.0.2.1/", DENY), ("https://198.18.0.1/", DENY),
    # numeric spellings of an IPv4 address
    ("https://2852039166/", DENY), ("http://2852039166/", DENY), ("https://0xa9fea9fe/", DENY),
    ("https://0251.0376.0251.0376/", DENY), ("http://0/", DENY), ("https://127.1/", DENY), ("https://010.1.2.3/", DENY),
    # syntax
    ("http://[::1%25eth0]:8080/mcp", DENY), ("http://127.0.0.1:0/mcp", DENY), ("https://x.example:0/", DENY),
    ("https://u:p@x.example/", DENY), ("https://" + "@x.example/", DENY), ("https://:p" + "@x.example/", DENY),
    ("http://evil.example\\@127.0.0.1/", DENY), ("ftp://x.example/", DENY), ("javascript:alert(1)", DENY),
    ("https://x.example/a b", DENY), ("https://x.example/\r\n", DENY), ("", DENY),
    # third review: trailing dots, malformed hosts, look-alikes, control / format characters, sizes
    ("http://10.0.0.1./mcp", DENY), ("http://127.0.0.1./mcp", DENY), ("http://127.0.0.1../mcp", DENY),
    ("https://8.8.8.8./mcp", DENY), ("https://./mcp", DENY), ("https://../mcp", DENY), ("https://.../mcp", DENY),
    ("http://localhost../mcp", DENY), ("http://.localhost/mcp", DENY), ("http://a..localhost/mcp", DENY),
    ("https://\uff4d\uff45\uff54\uff41\uff44\uff41\uff54\uff41.google.internal/mcp", DENY),
    ("https://metadata\u3002google\u3002internal/mcp", DENY), ("https://METADATA.google.internal/mcp", DENY),
    ("https://x\x7f.example/", DENY), ("https://x\x85.example/", DENY), ("https://x\u200b.example/", DENY),
    ("https://x\u202e.example/", DENY), ("https://x.example/\u2028", DENY), ("https://x.example/\t", DENY),
    ("https://" + "a" * 64 + ".example/", DENY), ("https://" + "a." * 127 + "com/", DENY),
    ("https://-x.example/", DENY), ("https://x_y.example/", DENY), ("https://x.example:/", DENY),
    ("http://3fff::1/", DENY), ("https://[3fff::1]/", DENY), ("https://192.88.99.1/", DENY), ("https://[2001:20::1]/", DENY),
    # …and what stays allowed
    ("http://localhost./m", ALLOW), ("https://x.example./m", ALLOW), ("https://b\u00fccher.example/m", ALLOW),
    ("https://[2001:4860:4860::8888]/", ALLOW), ("https://1.1.1.1/", ALLOW),
]


@pytest.mark.parametrize("url,ok", TABLE)
def test_address_policy_table(url, ok):
    if ok:
        guard.check_static(url)
    else:
        with pytest.raises(guard.UrlRefused):
            guard.check_static(url)


def test_names_are_resolved_and_every_address_judged():
    assert guard.check("https://nas.lan/mcp", resolve=lambda h, p: ["192.168.1.20"]).private is True
    assert guard.check("https://mcp.example/mcp", resolve=lambda h, p: ["93.184.216.34"]).private is False
    for answer in (["169.254.169.254"], ["93.184.216.34", "fd00:ec2::254"], ["100.100.100.200"]):
        with pytest.raises(guard.UrlRefused):
            guard.check("https://mcp.example/mcp", resolve=lambda h, p, a=answer: a)


CLASSIFY = [
    ("93.184.216.34", "public"), ("8.8.8.8", "public"), ("1.1.1.1", "public"), ("2606:4700::1111", "public"),
    ("2001:4860:4860::8888", "public"), ("10.1.2.3", "private"), ("100.64.3.4", "private"), ("127.0.0.1", "private"),
    ("::1", "private"), ("fd12::1", "private"), ("::ffff:10.1.2.3", "private"),
    ("fec0::1", "forbidden"), ("3fff::1", "forbidden"), ("3fff:fff::1", "forbidden"), ("4000::1", "forbidden"),
    ("100::1", "forbidden"), ("2001:10::1", "forbidden"), ("2001:20::1", "forbidden"), ("2001::1", "forbidden"),
    ("2001:db8::1", "forbidden"), ("2002:808:808::1", "forbidden"), ("192.88.99.1", "forbidden"),
    ("192.0.2.1", "forbidden"), ("198.51.100.1", "forbidden"), ("203.0.113.1", "forbidden"), ("198.18.0.1", "forbidden"),
    ("192.0.0.8", "forbidden"), ("0.1.2.3", "forbidden"), ("240.0.0.1", "forbidden"), ("255.255.255.255", "forbidden"),
    ("224.0.0.1", "forbidden"), ("ff02::1", "forbidden"), ("169.254.169.254", "forbidden"), ("fe80::1", "forbidden"),
    ("100.100.100.200", "forbidden"), ("fd00:ec2::254", "forbidden"), ("::ffff:8.8.8.8", "forbidden"),
    ("::8.8.8.8", "forbidden"), ("64:ff9b::808:808", "forbidden"), ("::", "forbidden"),
]


@pytest.mark.parametrize("addr,kind", CLASSIFY)
def test_public_is_an_allow_rule(addr, kind):
    """Defined by the module's own tables: the same on every Python version."""
    assert guard.classify(ipaddress.ip_address(addr)) == kind


def test_the_checked_url_is_the_normalised_one():
    assert guard.check("https://x.example./m", resolve=lambda h, p: ["93.184.216.34"]).url == "https://x.example/m"
    t = guard.check("https://B\u00fccher.example:8443/m?q=1", resolve=lambda h, p: ["93.184.216.34"])
    assert t.url == "https://xn--bcher-kva.example:8443/m?q=1" and t.host == "xn--bcher-kva.example"
    assert guard.check("http://localhost./m").url == "http://localhost/m"


def test_browser_url():
    assert guard.browser_url("https://idp.example/authorize?state=s") == "https://idp.example/authorize?state=s"
    assert guard.browser_url("http://127.0.0.1:5/cb") and guard.browser_url("http://localhost/cb")
    for bad in ("http://evil.example\\@127.0.0.1/", "http://u@127.0.0.1/", "http://intranet.example/", "javascript:alert(1)",
                "https://x/\r\nSet-Cookie: a", "https://x/ y", "data:text/html,x", "https://[fe80::1%25eth0]/"):
        assert guard.browser_url(bad) is None, bad


def test_redact_masks_credentials_in_urls_without_a_query():
    t = guard.redact("connect https://user:SUPERSECRET" + "@mcp.example/mcp failed; also http://tok3n" + "@h.example/")
    assert "SUPERSECRET" not in t and "tok3n" not in t and "mcp.example/mcp" in t


def test_redact_handles_both_quote_styles_and_queries():
    t = guard.redact("{'access_token': 'at-SECRET999', 'client_secret': 'cs-SECRET888'} "
                     '{"refresh_token": "rt-SECRET777"} POST https://idp/token?code=c0de&state=s Bearer abcdefghij api_key=k3y')
    for secret in ("at-SECRET999", "cs-SECRET888", "rt-SECRET777", "c0de", "abcdefghij", "k3y"):
        assert secret not in t, secret


def test_access_log_writes_the_raw_path_without_query_and_no_control_characters():
    from .. import parley_access_log as al
    lines = []

    class L:
        def info(self, fmt, *a): lines.append(fmt % a)

    class Req:
        remote, method = "127.0.0.1", "GET"
        raw_path = "/v1/health/oauth/callback/x%0aFAKE%20LINE?code=SECRETCODE&state=s"
        path = "/v1/health/oauth/callback/x\nFAKE LINE"

    class Resp:
        status = 200
    al.PathOnlyAccessLogger(L(), "").log(Req(), Resp(), 0.01)
    assert "SECRETCODE" not in lines[0] and "\n" not in lines[0] and "%0a" in lines[0]


@pytest.mark.parametrize("name", ["httpx", "httpcore.http11", "httpcore.connection", "mcp.client.streamable_http",
                                  "mcp.client.auth", "aiohttp.client"])
def test_client_request_logs_are_redacted_on_child_loggers_too(name):
    from .. import parley_access_log as al
    al.install_log_redaction()
    seen = []

    class H(logging.Handler):
        def emit(self, r): seen.append(r.getMessage())
    h = H()
    root = logging.getLogger()
    root.addHandler(h)                     # a handler where the gateway has one: on the root
    lg = logging.getLogger(name)
    old = lg.level
    lg.setLevel(logging.INFO)
    try:
        lg.info('HTTP Request: %s %s "%s"', "POST", "https://u:PW99@mcp.example/mcp?api_key=SECRET123", "HTTP/1.1 200 OK")
    finally:
        root.removeHandler(h)
        lg.setLevel(old)
    assert seen and "SECRET123" not in seen[0] and "PW99" not in seen[0]
    logging.getLogger("unrelated").warning("keep ?this=1 as is")   # other loggers untouched


def _silent_tls_server():
    """Accepts TCP and never answers: a TLS handshake against it hangs."""
    import socket as s_
    import threading as t_
    srv = s_.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(4)
    held = []

    def run():
        while True:
            try:
                c, _ = srv.accept()
            except OSError:
                return
            held.append(c)
    t_.Thread(target=run, daemon=True).start()
    return srv, held


def test_a_hanging_tls_handshake_ends_at_the_deadline():
    import time as t
    srv, held = _silent_tls_server()
    try:
        target = guard.check(f"https://127.0.0.1:{srv.getsockname()[1]}/mcp")
        t0 = t.monotonic()
        res = guard.probe(target, deadline_s=1.0)
        took = t.monotonic() - t0
        assert res.status == 0 and took < 1.6, took
    finally:
        srv.close()
        for c in held:
            c.close()


def test_abort_ends_a_hanging_tls_handshake_at_once():
    import threading as t_
    import time as t
    srv, held = _silent_tls_server()
    abort = t_.Event()
    try:
        target = guard.check(f"https://127.0.0.1:{srv.getsockname()[1]}/mcp")
        t_.Timer(0.2, abort.set).start()
        t0 = t.monotonic()
        res = guard.probe(target, deadline_s=10.0, abort=abort)
        took = t.monotonic() - t0
        assert res.status == 0 and res.error == "cancelled" and took < 0.8, took
    finally:
        srv.close()
        for c in held:
            c.close()
