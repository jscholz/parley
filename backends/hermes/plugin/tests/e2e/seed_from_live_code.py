"""Seed for the integrations upgrade test: sign in to the local fake OAuth MCP
server with the CURRENT LIVE plugin code (an older checkout of
backends/hermes/plugin, given as PARLEY_OLD_PLUGIN), exactly as it does on the
box, and save what it leaves behind — the config entry and hermes' token
files — plus the fake server's view of the grant, into SEED_OUT.

integrations_oauth_e2e.py (with PARLEY_E2E_SEED=SEED_OUT) then starts from
that state with the new code and checks status, Test and Reconnect, and that
the row id did not change. Runs on hermes 0.23 (the live line).
"""
from __future__ import annotations

import asyncio
import importlib
import json
import os
import shutil
import sys
import time
import types
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
home = Path(os.environ["HERMES_HOME"])
out = Path(os.environ["SEED_OUT"])
old = Path(os.environ["PARLEY_OLD_PLUGIN"])
port = int(os.environ.get("FAKE_PORT", "47123"))
if (home / "config.yaml").exists():
    sys.exit("refusing: HERMES_HOME must be an empty scratch dir")
(home / "config.yaml").write_text("mcp_servers: {}\n")
os.environ.setdefault("PARLEY_HEALTH_STATE_DIR", str(home / "health"))

sys.path.insert(0, str(HERE))
import fake_oauth_mcp  # noqa: E402

srv, state, base = fake_oauth_mcp.start(port)
pkg = types.ModuleType("parleyold")
pkg.__path__ = [str(old)]  # type: ignore[attr-defined]
sys.modules["parleyold"] = pkg
flows = importlib.import_module("parleyold.parley_integration_flows")
integ = importlib.import_module("parleyold.parley_integrations")

from hermes_cli.mcp_config import _save_mcp_server  # type: ignore  # noqa: E402
_save_mcp_server("legacycrm", {"url": f"{base}/mcp", "auth": "oauth"})
integ.invalidate_list_cache()
origin = "http://127.0.0.1:3001"
view = asyncio.new_event_loop().run_until_complete(flows.start_oauth("int-mcp-legacycrm", origin))
assert view.get("authorization_url"), view


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None
try:
    urllib.request.build_opener(NoRedirect).open(view["authorization_url"])
    raise SystemExit("expected a redirect")
except urllib.error.HTTPError as e:
    loc = e.headers["Location"]
q = {k: v[0] for k, v in parse_qs(urlparse(loc).query).items()}
res = flows.deliver_callback("legacycrm", code=q.get("code"), state=q.get("state"), error=None)
assert res.get("ok"), res
flows.get_flow(view["flow_id"]).worker_done.wait(60)
final = flows.get_flow(view["flow_id"]).view()
assert final["status"] == "done", final
out.mkdir(parents=True, exist_ok=True)
(out / "mcp-tokens").mkdir(exist_ok=True)
for f in (home / "mcp-tokens").glob("legacycrm*"):
    shutil.copy(f, out / "mcp-tokens" / f.name)
import yaml  # noqa: E402
cfg = (yaml.safe_load((home / "config.yaml").read_text()) or {})["mcp_servers"]["legacycrm"]
(out / "seed.json").write_text(json.dumps({"port": port, "server": "legacycrm", "config": cfg,
                                           "fake": {"clients": state.clients, "tokens": state.tokens, "refresh": state.refresh}}, indent=1))
print("seeded by the live code:", sorted(p.name for p in (out / "mcp-tokens").iterdir()), cfg, flush=True)
os._exit(0)
