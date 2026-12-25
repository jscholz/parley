"""End-to-end: Settings › Integrations against a REAL hermes (0.23.x or 1.0.x)
and a local fake OAuth + MCP server — no third-party service, no network.

Runs in hermes' own interpreter with a scratch HERMES_HOME (the caller sets
HERMES_HOME; this script refuses a home that already has a config.yaml or
state). The Parley plugin's real aiohttp routes are served on 127.0.0.1;
a tiny alias plays the Parley proxy's callback route; the script plays the
browser — on "another machine": the redirect goes to the proxy ORIGIN
(``http://parley-proxy.test:<port>``), never to a hermes loopback port.

Steps (each asserted):
  1. Add by URL, a server that answers without a sign-in → saved, its tool
     is in the live registry and callable (no restart)
  2. Add by URL, an OAuth server → saved as auth: oauth, row offers Connect
  3. Connect → authorization URL; DCR registered the proxy callback as the
     redirect URI; browser follows /authorize → 302 to the proxy route →
     plugin → flow done
  4. token file in $HERMES_HOME/mcp-tokens; tool registered and callable
     through hermes' registry (the fake server sees the authorised call)
  5. Remove → config entry, token files and the live tool are gone
Exit 0 = all green; prints one line per check.

Hermes 1.0.x — a throwaway container from the box image, never its data:
    S=$(mktemp -d); mkdir -p $S/home $S/hh
    docker run --rm --network none --user $(id -u):$(id -g) -v $PWD:/work:ro -v $S:/scratch \
      -e HOME=/scratch/hh -e HERMES_HOME=/scratch/home -e HERMES_WRITE_SAFE_ROOT=/scratch/home \
      -e HERMES_DISABLE_LAZY_INSTALLS=1 -e PARLEY_HEALTH_RUNNERS= -w /scratch \
      --entrypoint /opt/hermes/.venv/bin/python <image> /work/backends/hermes/plugin/tests/e2e/integrations_oauth_e2e.py
Hermes 0.23.x — the generation interpreter with a scratch home, never ~/.hermes:
    S=$(mktemp -d); mkdir -p $S/home $S/hh; cd $S
    env -u PYTHONPATH HOME=$S/hh HERMES_HOME=$S/home HERMES_DISABLE_LAZY_INSTALLS=1 PARLEY_HEALTH_RUNNERS= \
      PYTHONPATH=~/.hermes/hermes-agent "$py" <repo>/backends/hermes/plugin/tests/e2e/integrations_oauth_e2e.py
"""
from __future__ import annotations

import asyncio
import importlib
import json
import os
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

home = Path(os.environ.get("HERMES_HOME") or "")
if not home or not home.is_dir() or (home / "config.yaml").exists() or (home / "state.db").exists():
    sys.exit(f"refusing: HERMES_HOME must be an EMPTY scratch dir (got {home!s})")
(home / "config.yaml").write_text("mcp_servers: {}\n")
os.environ.setdefault("PARLEY_HEALTH_STATE_DIR", str(home / "health"))
os.environ["PARLEY_HEALTH_RUNNERS"] = ""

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


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, bool(ok)))
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f" — {detail}" if detail else ""), flush=True)


# ── the plugin's routes + a proxy-callback alias, on a background loop ──
from aiohttp import web  # noqa: E402


class _Adapter:
    def _check_http_auth(self, request):
        return True


async def _proxy_callback(request):
    # What proxy/parley/health.ts does: forward the provider's query to the agent.
    r = await hr.handle_oauth_callback(_Adapter(), request)
    body = json.loads(r.text)
    return web.Response(status=r.status, text=f"<p>{body.get('message')}</p>", content_type="text/html")

app = web.Application()
hr.register_health_routes(app, _Adapter())
app.router.add_get("/api/parley/integrations/oauth/callback/{server}", _proxy_callback)
loop = asyncio.new_event_loop()
ready = threading.Event()
port_ref: list = []


def _serve() -> None:
    asyncio.set_event_loop(loop)
    runner = web.AppRunner(app)
    loop.run_until_complete(runner.setup())
    site = web.TCPSite(runner, "127.0.0.1", 0)
    loop.run_until_complete(site.start())
    port_ref.append(site._server.sockets[0].getsockname()[1])  # type: ignore[union-attr]
    ready.set()
    loop.run_forever()

threading.Thread(target=_serve, daemon=True).start()
ready.wait(10)
PORT = port_ref[0]
AGENT = f"http://127.0.0.1:{PORT}"
ORIGIN = f"http://parley-proxy.test:{PORT}"        # what the browser on the other machine uses
fake_srv, fake_state, FAKE = fake_oauth_mcp.start()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None

opener = urllib.request.build_opener(_NoRedirect)


def http(method: str, url: str, body=None, timeout: float = 120):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with opener.open(req, timeout=timeout) as r:
            raw, status, headers = r.read(), r.status, r.headers
    except urllib.error.HTTPError as e:
        raw, status, headers = e.read(), e.code, e.headers
    try:
        return status, json.loads(raw or b"{}"), headers
    except Exception:
        return status, raw.decode("utf-8", "replace"), headers


def poll(flow_id: str, timeout: float = 120) -> dict:
    t0 = time.time()
    while time.time() - t0 < timeout:
        st, view, _h = http("GET", f"{AGENT}/v1/health/flows/{flow_id}")
        if view.get("status") in ("done", "error", "cancelled"):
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
    st, body, _h = http("GET", f"{AGENT}/v1/health")
    return {i["id"]: i for i in body.get("data", [])}


def wait_for(fn, timeout: float = 30.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = fn()
        if v:
            return v
        time.sleep(0.25)
    return fn()


print(f"hermes backend: {backends.current().name} · home {home} · agent {AGENT} · fake {FAKE}", flush=True)
try:
    from hermes_cli import __version__ as hv  # type: ignore
except Exception:
    hv = "?"
print(f"hermes version: {hv}", flush=True)

# 1. add by URL, no sign-in
st, view, _h = http("POST", f"{AGENT}/v1/health/catalog/{flows.ADD_BY_URL}/add",
                    {"env": {"name": "fakeplain", "url": f"{FAKE}/plain/mcp"}, "origin": ORIGIN})
check("add-by-url (plain) accepted", st == 202, f"{st} {view}")
final = poll(view.get("flow_id", ""))
check("add-by-url (plain) done", final.get("status") == "done", str(final))
plain_tools = wait_for(lambda: registry_names("ping_plain"))
check("plain server's tool is live without a restart", bool(plain_tools), str(plain_tools))
if plain_tools:
    out = call_tool(plain_tools[0], {})
    check("plain tool callable through hermes' registry", "pong" in out, out[:200])

# 2. add by URL, OAuth server
st, view, _h = http("POST", f"{AGENT}/v1/health/catalog/{flows.ADD_BY_URL}/add",
                    {"env": {"name": "fakecrm", "url": f"{FAKE}/mcp"}, "origin": ORIGIN})
final = poll(view.get("flow_id", ""))
check("add-by-url (OAuth) saved and asks for Connect", final.get("status") == "done" and "Connect" in (final.get("message") or ""), str(final))
it = items().get("int-mcp-fakecrm") or {}
acts = [a["id"] for a in (it.get("integration") or {}).get("actions", [])]
check("row offers Connect + Remove", acts == ["connect", "remove"], str(acts))

# 3. connect
st, view, _h = http("POST", f"{AGENT}/v1/health/int-mcp-fakecrm/actions/connect", {"origin": ORIGIN})
check("connect started", st == 202 and view.get("status") == "waiting" and view.get("authorization_url"), f"{st} {view}")
auth_url = view.get("authorization_url") or ""
if not auth_url:
    print("no authorization URL; stopping", flush=True)
    os._exit(1)
regs = fake_state.clients
reg_uris = [u for c in regs.values() for u in c.get("redirect_uris", [])]
want = f"{ORIGIN}/api/parley/integrations/oauth/callback/fakecrm"
check("DCR registered the PROXY callback (not a loopback)", reg_uris == [want], str(reg_uris))
st, _b, hdrs = http("GET", auth_url)
loc = hdrs.get("Location", "") if hdrs else ""
check("provider redirects the browser to the proxy origin", st == 302 and loc.startswith(want + "?"), f"{st} {loc[:120]}")
p = urlparse(loc)
st, body, _h = http("GET", f"{AGENT}{p.path}?{p.query}")      # parley-proxy.test resolves to the proxy
check("proxy callback accepted", st == 200 and "Signed in" in str(body), f"{st} {str(body)[:120]}")
final = poll(view.get("flow_id", ""))
check("flow reaches done", final.get("status") == "done", str(final))

# 4. tokens + live tool
tok = home / "mcp-tokens" / "fakecrm.json"
tok_ok = tok.exists() and "access_token" in tok.read_text()
check("token file in $HERMES_HOME/mcp-tokens", tok_ok, str(sorted(p.name for p in (home / "mcp-tokens").glob("*")) if (home / "mcp-tokens").exists() else "no dir"))
crm_tools = wait_for(lambda: registry_names("echo_secret"))
check("OAuth server's tool is live without a restart", bool(crm_tools), str(crm_tools))
if crm_tools:
    out = call_tool(crm_tools[0], {"text": "hello"})
    check("OAuth tool callable with the stored token", "SECRET-ECHO:hello" in out, out[:200])
it = items().get("int-mcp-fakecrm") or {}
check("row shows connected + OK", (it.get("integration") or {}).get("connected") is True and it.get("worst") == "OK",
      f"{it.get('worst')} {(it.get('integration') or {}).get('connected')} {it.get('report', '')[:80]}")
cfg_text = (home / "config.yaml").read_text()
print("config.yaml after connect:\n" + "\n".join("    " + ln for ln in cfg_text.splitlines()), flush=True)

# 5. remove
st, body, _h = http("POST", f"{AGENT}/v1/health/int-mcp-fakecrm/actions/remove", {})
check("remove done", st == 200 and body.get("status") == "done", f"{st} {body}")
import yaml  # noqa: E402
servers = (yaml.safe_load((home / "config.yaml").read_text()) or {}).get("mcp_servers") or {}
check("config entry gone", "fakecrm" not in servers and "fakeplain" in servers, str(list(servers)))
left = sorted((home / "mcp-tokens").glob("fakecrm*")) if (home / "mcp-tokens").exists() else []
def _secret_keys(p):
    try:
        d = json.loads(p.read_text())
    except Exception:
        return []
    return [k for k in ("access_token", "refresh_token", "client_secret") if isinstance(d, dict) and d.get(k)]
secret_left = [p.name for p in left if p.suffix == ".json" and _secret_keys(p)]
check("token + client-secret files gone", not secret_left and not (home / "mcp-tokens" / "fakecrm.json").exists()
      and not (home / "mcp-tokens" / "fakecrm.client.json").exists(),
      f"left: {[p.name for p in left]} (no secrets; what hermes' own remove keeps)")
gone = wait_for(lambda: not registry_names("echo_secret"))
check("live tool deregistered", bool(gone), str(registry_names("echo_secret")))
check("row gone from the pane", "int-mcp-fakecrm" not in items())

bad = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(bad)}/{len(results)} checks passed" + (f"; FAILED: {bad}" if bad else ""), flush=True)
os._exit(1 if bad else 0)
