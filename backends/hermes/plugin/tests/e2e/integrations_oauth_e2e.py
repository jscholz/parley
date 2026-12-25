"""End-to-end: Settings › Integrations through the REAL Parley proxy
(server.ts, its CSRF rule, proxy/parley/health.ts, the HTTP upstream with
its bearer token) and the plugin's real aiohttp routes, against a REAL hermes
(0.23.x or 1.0.x) and a local fake OAuth + MCP server. No third-party
service; nothing but 127.0.0.1.

The proxy runs as a sandbox instance on a free port: its home is a scratch
dir, its only upstream is this script's plugin server, the audio bridge
points at a dead port. HERMES_HOME must be an EMPTY scratch dir (refused
otherwise). The script plays the browser on ANOTHER machine: requests reach
the proxy the way a `tailscale serve` front delivers them (X-Forwarded-Host
parley-host.test, X-Forwarded-Proto https, from loopback), so the redirect
URI is https://parley-host.test/… — never a hermes loopback port.

Checks: add by URL (plain + OAuth), the address policy, cross-site and
downgrade refusals, Connect through the proxy origin, the callback's
binding (forged state, wrong server, replay, refusal), the token on disk,
the tool live and callable without a restart (also after the server was
parked by a failed connect), re-registration from another allowed origin,
Remove during a waiting sign-in, Remove, traversal / malformed escapes, and
a scan of every flow document, proxy log line, plugin/hermes log line and
the probe cache for any token, code, verifier or client secret.

Hermes 1.0.x — a throwaway container from the box image, never its data:
    S=$(mktemp -d); mkdir -p $S/home $S/hh
    docker run --rm --network none --user $(id -u):$(id -g) -v $PWD:/work:ro \\
      -v <parley>/node_modules:<parley>/node_modules:ro -v $S:/scratch \\
      -e HOME=/scratch/hh -e HERMES_HOME=/scratch/home -e HERMES_WRITE_SAFE_ROOT=/scratch/home \\
      -e HERMES_DISABLE_LAZY_INSTALLS=1 -e PARLEY_HEALTH_RUNNERS= -w /scratch \\
      --entrypoint /opt/hermes/.venv/bin/python <image> /work/backends/hermes/plugin/tests/e2e/integrations_oauth_e2e.py
Hermes 0.23.x — the generation interpreter with a scratch home, never ~/.hermes:
    S=$(mktemp -d); mkdir -p $S/home $S/hh; cd $S
    env -u PYTHONPATH HOME=$S/hh HERMES_HOME=$S/home HERMES_DISABLE_LAZY_INSTALLS=1 PARLEY_HEALTH_RUNNERS= \\
      PYTHONPATH=~/.hermes/hermes-agent "$py" <repo>/backends/hermes/plugin/tests/e2e/integrations_oauth_e2e.py
Exit 0 = every check passed (one PASS/FAIL line per check).
"""
from __future__ import annotations

import asyncio
import importlib
import json
import logging
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import types
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parent.parent
REPO = PLUGIN.parent.parent.parent

home = Path(os.environ.get("HERMES_HOME") or "")
if not home or not home.is_dir() or (home / "config.yaml").exists() or (home / "state.db").exists():
    sys.exit(f"refusing: HERMES_HOME must be an EMPTY scratch dir (got {home!s})")
SEED = os.environ.get("PARLEY_E2E_SEED")      # state left by the LIVE code (seed_from_live_code.py)
seed = json.loads((Path(SEED) / "seed.json").read_text()) if SEED else None
if seed:
    import yaml as _yaml
    (home / "config.yaml").write_text(_yaml.safe_dump({"mcp_servers": {seed["server"]: seed["config"]}}))
    (home / "mcp-tokens").mkdir(exist_ok=True)
    for f in (Path(SEED) / "mcp-tokens").iterdir():
        shutil.copy(f, home / "mcp-tokens" / f.name)
else:
    (home / "config.yaml").write_text("mcp_servers: {}\n")
os.environ.setdefault("PARLEY_HEALTH_STATE_DIR", str(home / "health"))
os.environ["PARLEY_HEALTH_RUNNERS"] = ""
os.environ.pop("PARLEY_PUBLIC_ORIGIN", None)

# Every log line the plugin and hermes write during the run, for the secret scan.
log_lines: list = []


class _Keep(logging.Handler):
    def emit(self, record):
        try:
            log_lines.append(record.getMessage() + ("\n" + self.format(record) if record.exc_info else ""))
        except Exception:
            pass
logging.getLogger().addHandler(_Keep(level=logging.DEBUG))
logging.getLogger().setLevel(logging.DEBUG)

sys.path.insert(0, str(HERE))
import fake_oauth_mcp  # noqa: E402

pkg = types.ModuleType("parleyplug")
pkg.__path__ = [str(PLUGIN)]  # type: ignore[attr-defined]
sys.modules["parleyplug"] = pkg
flows = importlib.import_module("parleyplug.parley_integration_flows")
integ = importlib.import_module("parleyplug.parley_integrations")
hr = importlib.import_module("parleyplug.parley_route_health")
backends = importlib.import_module("parleyplug.parley_integration_backends")

results: list = []
docs: list = []          # every JSON document the "browser" received


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, bool(ok)))
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f" — {detail}" if detail else ""), flush=True)


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


# ── the plugin's routes, with the real bearer-token check ──
from aiohttp import web  # noqa: E402

TOKEN = "e2e-" + secrets.token_urlsafe(16)


class _Adapter:
    def _check_http_auth(self, request):
        return request.headers.get("Authorization", "") == f"Bearer {TOKEN}"

app = web.Application()
hr.register_health_routes(app, _Adapter())
loop = asyncio.new_event_loop()
ready = threading.Event()
plugin_port: list = []


def _serve() -> None:
    asyncio.set_event_loop(loop)
    access_log = importlib.import_module("parleyplug.parley_access_log")
    access_log.install_log_redaction()                                                # as the plugin does
    runner = web.AppRunner(app, access_log_class=access_log.PathOnlyAccessLogger)   # as the plugin's own server
    loop.run_until_complete(runner.setup())
    site = web.TCPSite(runner, "127.0.0.1", 0)
    loop.run_until_complete(site.start())
    plugin_port.append(site._server.sockets[0].getsockname()[1])  # type: ignore[union-attr]
    ready.set()
    loop.run_forever()

threading.Thread(target=_serve, daemon=True).start()
ready.wait(10)
AGENT = f"http://127.0.0.1:{plugin_port[0]}"
fake_srv, fake_state, FAKE = (fake_oauth_mcp.start(seed["port"], seed=seed["fake"]) if seed
                              else fake_oauth_mcp.start(int(os.environ.get("FAKE_PORT", "0"))))

# ── the real proxy, sandboxed ──
PORT, DEAD = free_port(), free_port()
proxy_home = home.parent / "parley-proxy-home"
proxy_home.mkdir(exist_ok=True)
shutil.copy(REPO / "example.parley.config.yaml", proxy_home / "parley.config.yaml")
proxy_env = {
    "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "HOME": str(proxy_home),
    "PORT": str(PORT), "PARLEY_HOME": str(proxy_home), "PARLEY_CONFIG": str(proxy_home / "parley.config.yaml"),
    "PARLEY_PLATFORM_URL": AGENT, "UPSTREAM_URL": AGENT, "PARLEY_PLATFORM_TOKEN": TOKEN, "UPSTREAM_TOKEN": TOKEN,
    "PARLEY_AUDIO_BRIDGE_URL": f"http://127.0.0.1:{DEAD}", "PARLEY_ENV_FILE": str(proxy_home / ".env"),
}
proxy_log = open(home.parent / "proxy.log", "w")
node = os.environ.get("NODE") or shutil.which("node") or "node"
proxy = subprocess.Popen([node, "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server.ts"],
                         cwd=str(REPO), env=proxy_env, stdout=proxy_log, stderr=subprocess.STDOUT, start_new_session=True)


def stop_proxy() -> None:
    try:
        os.killpg(proxy.pid, signal.SIGKILL)
    except Exception:
        pass

PROXY = f"http://127.0.0.1:{PORT}"
t0 = time.time()
while time.time() - t0 < 60:
    try:
        with urllib.request.urlopen(f"{PROXY}/health", timeout=2) as r:
            if r.status == 200:
                break
    except Exception:
        time.sleep(0.3)
else:
    stop_proxy()
    sys.exit("the sandbox proxy did not come up: " + (home.parent / "proxy.log").read_text()[-2000:])

HOST = "parley-host.test"                     # the name the other machine's browser uses
ORIGIN = f"https://{HOST}"
FRONT = {"X-Forwarded-Host": HOST, "X-Forwarded-Proto": "https"}   # what `tailscale serve` adds


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None

opener = urllib.request.build_opener(_NoRedirect)


def http(method: str, url: str, body=None, headers=None, raw_body: bytes = None, timeout: float = 120):
    data = raw_body if raw_body is not None else (json.dumps(body).encode() if body is not None else None)
    h = {"Content-Type": "application/json"} if data is not None else {}
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with opener.open(req, timeout=timeout) as r:
            raw, status, hdrs = r.read(), r.status, r.headers
    except urllib.error.HTTPError as e:
        raw, status, hdrs = e.read(), e.code, e.headers
    try:
        out = json.loads(raw or b"{}")
        docs.append(out)
    except Exception:
        out = raw.decode("utf-8", "replace")
        docs.append(out)
    return status, out, hdrs


def raw_get(path: str, headers=None) -> int:
    """A request with the path exactly as written (no client-side dot-segment folding)."""
    s = socket.create_connection(("127.0.0.1", PORT), 10)
    extra = "".join(f"{k}: {v}\r\n" for k, v in (headers or {}).items())
    s.sendall(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\n{extra}Connection: close\r\n\r\n".encode())
    data = b""
    while b"\r\n" not in data:
        chunk = s.recv(4096)
        if not chunk:
            break
        data += chunk
    s.close()
    try:
        return int(data.split(b" ", 2)[1])
    except Exception:
        return 0


def browser(method: str, path: str, body=None, **kw):
    """The browser on the other machine, through the TLS front."""
    return http(method, PROXY + path, body, headers={**FRONT, "Origin": ORIGIN, **(kw.pop("headers", {}))}, **kw)


def poll(flow_id: str, timeout: float = 120) -> dict:
    t0 = time.time()
    view: dict = {}
    while time.time() - t0 < timeout:
        st, view, _h = browser("GET", f"/api/parley/health/flows/{flow_id}")
        if isinstance(view, dict) and view.get("status") in ("done", "error", "cancelled"):
            return view
        time.sleep(0.25)
    return view


def registry_names(fragment: str) -> list:
    from tools.registry import registry  # type: ignore
    return sorted(e.name for e in registry.get_all_entries() if fragment in e.name)


def call_tool(name: str, args: dict) -> str:
    from tools.registry import registry  # type: ignore
    return str(registry.dispatch(name, args))


def items() -> dict:
    integ.invalidate_list_cache()
    st, body, _h = browser("GET", "/api/parley/health")
    return {i["id"]: i for i in (body.get("data", []) if isinstance(body, dict) else [])}


def wait_for(fn, timeout: float = 30.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = fn()
        if v:
            return v
        time.sleep(0.25)
    return fn()


def follow_provider(auth_url: str, want_prefix: str):
    """The browser at the provider: /authorize answers 302 to the proxy route."""
    st, _b, hdrs = http("GET", auth_url)
    loc = hdrs.get("Location", "") if hdrs else ""
    return st, loc, loc.startswith(want_prefix + "?")


def land(loc: str, headers=None):
    p = urlparse(loc)
    return http("GET", f"{PROXY}{p.path}?{p.query}", headers=headers if headers is not None else FRONT)


def add(name: str, url: str):
    return browser("POST", f"/api/parley/health/catalog/{flows.ADD_BY_URL}/add", {"env": {"name": name, "url": url}})


try:
    print(f"hermes backend: {backends.current().name} · agent {AGENT} · proxy {PROXY} · fake {FAKE}", flush=True)
    try:
        from hermes_cli import __version__ as hv  # type: ignore
    except Exception:
        hv = "?"
    print(f"hermes version: {hv}", flush=True)

    # ── 0. upgrade: a server the LIVE code connected keeps working, same row ──
    if seed:
        name = seed["server"]
        rid = f"int-mcp-{name}"
        it = items().get(rid) or {}
        check("upgrade: the live code's server keeps its row id and shows connected",
              bool(it) and (it.get("integration") or {}).get("connected") is True, f"{rid} {it.get('report', '')[:80]}")
        st, body, _h = browser("POST", f"/api/parley/health/{rid}/run", {})
        check("upgrade: Test still works", st == 200 and body.get("worst") == "OK" and "echo_secret" in body.get("report", ""),
              f"{st} {str(body)[:120]}")
        st, view, _h = browser("POST", f"/api/parley/health/{rid}/actions/connect", {})
        want0 = f"{ORIGIN}/api/parley/integrations/oauth/callback/{name}"
        st0, loc0, ok0 = follow_provider(view.get("authorization_url") or "", want0) if st == 202 else (0, "", False)
        st1, _b, _h = land(loc0) if ok0 else (0, None, None)
        final = poll(view.get("flow_id", "")) if st == 202 else {}
        check("upgrade: Reconnect still works", ok0 and st1 == 200 and final.get("status") == "done", f"{st} {st0} {st1} {final.get('status')}")
        up_tools = wait_for(lambda: registry_names(f"{name}__echo_secret"))
        check("upgrade: its tool is live and callable", bool(up_tools) and "SECRET-ECHO:x" in call_tool(up_tools[0], {"text": "x"}), str(up_tools))
        fake_state.clients.clear()      # the remaining checks count registrations from here

    # ── cross-site and malformed requests never reach a flow ──
    st, _b, _h = http("POST", f"{PROXY}/api/parley/health/catalog/{flows.ADD_BY_URL}/add",
                      {"env": {"name": "x1", "url": f"{FAKE}/plain/mcp"}}, headers={"Origin": "https://evil.example"})
    check("cross-site Add refused by the proxy's CSRF rule", st == 403, str(st))
    st, _b, _h = http("POST", f"{PROXY}/api/parley/health/catalog/{flows.ADD_BY_URL}/add",
                      raw_body=b'{"env":{"name":"x1","url":"http://127.0.0.1:1/"}}', headers={"Content-Type": "text/plain"})
    check("simple-content-type Add refused (415)", st == 415, str(st))
    codes = [raw_get(p) for p in ("/api/parley/health/flows/%2e%2e", "/api/parley/health/flows/..",
                                  "/api/parley/integrations/oauth/callback/%2e%2e?state=x", "/api/parley/health/flows/%ZZ",
                                  "/api/parley/integrations/oauth/callback/%ZZ")]
    check("traversal and malformed escapes answer 400", codes == [400] * 5, str(codes))

    # ── address policy ──
    st, body, _h = add("meta", "http://169.254.169.254/latest/meta-data/")
    check("metadata address refused", st == 400, f"{st} {body}")
    st, body, _h = add("pubhttp", "http://8.8.8.8/mcp")
    check("public server over plain http refused", st == 400 and "https" in str(body), f"{st} {body}")
    st, view, _h = add("redir", f"{FAKE}/redirect/mcp")
    final = poll(view.get("flow_id", "")) if st == 202 else {}
    check("redirecting server refused, nothing saved", final.get("status") == "error" and "redirect" in str(final.get("error")), str(final))

    # ── 1. add by URL, no sign-in ──
    st, view, _h = add("fakeplain", f"{FAKE}/plain/mcp")
    final = poll(view.get("flow_id", "")) if st == 202 else view
    check("add-by-url (plain) done", final.get("status") == "done", str(final))
    plain_tools = wait_for(lambda: registry_names("ping_plain"))
    check("plain server's tool is live without a restart", bool(plain_tools), str(plain_tools))
    if plain_tools:
        out = call_tool(plain_tools[0], {})
        check("plain tool callable through hermes' registry", "pong" in out, out[:200])

    # ── 2. add by URL, OAuth server ──
    st, view, _h = add("fakecrm", f"{FAKE}/mcp")
    final = poll(view.get("flow_id", ""))
    check("add-by-url (OAuth) saved and asks for Connect", final.get("status") == "done" and "Connect" in (final.get("message") or ""), str(final))
    it = items().get("int-mcp-fakecrm") or {}
    acts = [a["id"] for a in (it.get("integration") or {}).get("actions", [])]
    check("row offers Connect + Remove", acts == ["connect", "remove"], str(acts))
    # Let the running agent try it once without a token: hermes parks it.
    backends.current().reload_live("fakecrm")

    # ── 3. connect refusals ──
    st, body, _h = http("POST", f"{PROXY}/api/parley/health/int-mcp-fakecrm/actions/connect", {},
                        headers={**FRONT, "Origin": f"http://{HOST}"})
    check("http Origin for an https front refused (no downgrade)", st == 400, f"{st} {body}")
    st, body, _h = http("POST", f"{PROXY}/api/parley/health/int-mcp-fakecrm/actions/connect", {"origin": "https://attacker.example"},
                        headers={**FRONT, "Origin": "https://attacker.example"})
    check("foreign Origin refused", st in (400, 403), f"{st} {body}")

    # ── 4. connect (through the front) ──
    st, view, _h = browser("POST", "/api/parley/health/int-mcp-fakecrm/actions/connect", {"origin": "https://attacker.example"})
    check("connect started", st == 202 and view.get("status") == "waiting" and str(view.get("authorization_url", "")).startswith(FAKE), f"{st} {view}")
    auth_url = view.get("authorization_url") or ""
    if not auth_url:
        raise SystemExit("no authorization URL; stopping")
    want = f"{ORIGIN}/api/parley/integrations/oauth/callback/fakecrm"
    reg_uris = [u for c in fake_state.clients.values() for u in c.get("redirect_uris", [])]
    check("DCR registered the proxy-derived callback (client's body origin ignored)", reg_uris == [want], str(reg_uris))
    st, loc, ok = follow_provider(auth_url, want)
    check("provider redirects the browser to the proxy origin", st == 302 and ok, f"{st} {loc[:100]}")
    p = urlparse(loc)
    forged = loc.replace("state=", "state=x")
    st, body, hdrs = land(forged)
    check("forged state refused", st == 400 and "expired" in str(body), f"{st}")
    st, body, _h = http("GET", f"{PROXY}/api/parley/integrations/oauth/callback/fakeplain?{p.query}", headers=FRONT)
    check("right state for the wrong server refused", st == 400, f"{st}")
    st, body, hdrs = land(loc)
    check("proxy callback accepted, page has no script, no referrer", st == 200 and "Signed in" in str(body) and "<script" not in str(body)
          and (hdrs.get("Referrer-Policy") == "no-referrer"), f"{st} {str(body)[:80]}")
    final = poll(view.get("flow_id", ""))
    check("flow reaches done", final.get("status") == "done", str(final))
    st, body, _h = land(loc)
    check("replayed callback refused", st == 400, f"{st}")

    # ── 5. tokens + live tool ──
    tok = home / "mcp-tokens" / "fakecrm.json"
    check("token file in $HERMES_HOME/mcp-tokens", tok.exists() and "access_token" in tok.read_text(),
          str(sorted(x.name for x in (home / "mcp-tokens").glob("*")) if (home / "mcp-tokens").exists() else "no dir"))
    crm_tools = wait_for(lambda: registry_names("fakecrm__echo_secret"))
    check("OAuth server's tool is live without a restart (after being parked)", bool(crm_tools), str(crm_tools))
    if crm_tools:
        out = call_tool(crm_tools[0], {"text": "hello"})
        check("OAuth tool callable with the stored token", "SECRET-ECHO:hello" in out, out[:200])
    it = items().get("int-mcp-fakecrm") or {}
    check("row shows connected + OK", (it.get("integration") or {}).get("connected") is True and it.get("worst") == "OK",
          f"{it.get('worst')} {(it.get('integration') or {}).get('connected')}")

    # ── 6. another allowed origin (this machine, loopback http) re-registers ──
    local = f"http://127.0.0.1:{PORT}"
    st, view, _h = http("POST", f"{PROXY}/api/parley/health/int-mcp-fakecrm/actions/connect", {}, headers={"Origin": local})
    want2 = f"{local}/api/parley/integrations/oauth/callback/fakecrm"
    reg_uris = [u for c in fake_state.clients.values() for u in c.get("redirect_uris", [])]
    check("reconnect from another allowed origin re-registers", st == 202 and reg_uris[-1:] == [want2], f"{st} {reg_uris}")
    st2, loc2, ok2 = follow_provider(view.get("authorization_url") or "", want2)
    st3, body3, _h = land(loc2, headers={})
    final = poll(view.get("flow_id", ""))
    check("…and that sign-in completes", ok2 and st3 == 200 and final.get("status") == "done", f"{st2} {st3} {final.get('status')}")

    # ── 7. remove during a waiting sign-in ──
    st, view, _h = browser("POST", "/api/parley/health/int-mcp-fakecrm/actions/connect", {})
    st_, loc3, _ok = follow_provider(view.get("authorization_url") or "", want)
    st, body, _h = browser("POST", "/api/parley/health/int-mcp-fakecrm/actions/remove", {})
    check("remove during a waiting sign-in done", st == 200 and body.get("status") == "done", f"{st} {body}")
    st, body, _h = land(loc3)
    check("the late callback finds nothing to complete", st == 400, f"{st}")
    import yaml  # noqa: E402
    time.sleep(1)
    servers = (yaml.safe_load((home / "config.yaml").read_text()) or {}).get("mcp_servers") or {}
    check("config entry gone and stays gone", "fakecrm" not in servers and "fakeplain" in servers, str(list(servers)))
    left = sorted((home / "mcp-tokens").glob("fakecrm*")) if (home / "mcp-tokens").exists() else []

    def _secret_keys(path):
        try:
            d = json.loads(path.read_text())
        except Exception:
            return []
        return [k for k in ("access_token", "refresh_token", "client_secret") if isinstance(d, dict) and d.get(k)]
    secret_left = [x.name for x in left if x.suffix == ".json" and _secret_keys(x)]
    check("token + client-secret files gone", not secret_left and not (home / "mcp-tokens" / "fakecrm.json").exists(),
          f"left: {[x.name for x in left]} (no secrets; what hermes' own remove keeps)")
    gone = wait_for(lambda: not registry_names("fakecrm__echo_secret"))
    check("live tool deregistered", bool(gone), str(registry_names("fakecrm__echo_secret")))
    check("row gone from the pane", "int-mcp-fakecrm" not in items())

    # ── 8. no secret anywhere ──
    proxy_log.flush()
    blob = json.dumps(docs, default=str) + "\n".join(log_lines) + (home.parent / "proxy.log").read_text()
    cache_file = Path(os.environ["PARLEY_HEALTH_STATE_DIR"]) / "integrations.json"
    blob += cache_file.read_text() if cache_file.exists() else ""
    minted = [s for s in fake_state.secrets if s]
    leaked = [s[:6] + "…" for s in minted if s in blob]
    if leaked:
        for src_name, text in (("docs", json.dumps(docs, default=str)), ("logs", "\n".join(log_lines)),
                               ("proxy.log", (home.parent / "proxy.log").read_text())):
            for s in minted:
                i = text.find(s)
                if i >= 0:
                    print(f"  leak in {src_name}: …{text[max(0, i - 160):i][-160:]!r}", flush=True)
    check(f"no token / code / verifier / client secret in {len(docs)} flow documents, {len(log_lines)} plugin+hermes log lines, "
          f"the proxy log or the probe cache ({len(minted)} values checked)", bool(minted) and not leaked, str(leaked))
finally:
    stop_proxy()

bad = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(bad)}/{len(results)} checks passed" + (f"; FAILED: {bad}" if bad else ""), flush=True)
os._exit(1 if bad else 0)
