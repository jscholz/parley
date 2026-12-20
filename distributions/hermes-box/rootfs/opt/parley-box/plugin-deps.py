"""Build Hermes' dependency environment for the plugins the box enables, before
the gateway starts (cont-init 03-parley-box, after configure.py).

Why: Hermes runs every plugin's Python packages from a PM "dependency
generation" (a venv under $HERMES_HOME/installs) built from core + the ENABLED
plugins' declarations (plugin.yaml pip_dependencies). Hermes' own boot step
(stage2, inside 01-hermes-setup) re-resolves that generation, but on a fresh
volume it runs before this box enables the parley and hindsight plugins. The
gateway then started on the image's own environment, which lacks their
packages:

  * "install out of sync (venv: out of sync with uv.lock)": PM's currency check
    hashes the enabled member set into the expected stamp, so it no longer
    matched the image's recorded one;
  * "parley error: No module named 'py_vapid'": the hermes launcher resets
    PYTHONPATH, so /opt/parley-pydeps never reaches the gateway; the plugin
    loaded only after Hermes' background default-plugin install happened to
    publish a generation including it (~35 s later, and never on a box that
    cannot reach the plugin catalog).

Doing the same re-resolution here, once the box's plugins are enabled, makes
the first gateway start find everything. Later boots are already current
(stage2 handles image upgrades), so this returns at once.
"""
import sys
import time

from pm.client import sync_venv
from pm.install import venv_is_current

if venv_is_current():
    print("[parley-box] plugin dependencies: current")
    sys.exit(0)
t0 = time.monotonic()
print("[parley-box] plugin dependencies: building Hermes' dependency environment for the enabled plugins", flush=True)
sync_venv(None, explicit=True)
ok = venv_is_current()
print(f"[parley-box] plugin dependencies: {'ready' if ok else 'STILL OUT OF SYNC'} in {time.monotonic() - t0:.0f}s")
sys.exit(0 if ok else 1)
