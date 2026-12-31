"""Memory health for the Parley box — what Settings > Health shows as "memory".

Memory fails silently: a reply never says that nothing was saved. This check
makes it visible. It writes the report Parley's Health section reads
(``<state dir>/memory.report.txt`` + ``memory.last-run``, the format of
backends/hermes/plugin/parley_route_health.py) and, in --watch mode, pushes a
notification when memory goes from working to failing.

  health.py                 one run with the end-to-end probe (Settings > Health > Run;
                            the runner appends --no-alert)
  health.py --watch 900     every 900 s, light checks only (no model tokens), alerts on FAIL

Checks:
  server      the memory server and its database answer (/health)
  model       which model extraction goes to (the agent's own, via the relay); no model
              connected = memory idle, not an error
  extraction  the relay's last call (a failure there is a dropped memory)
  saves       the bank's recent retain operations: the latest failed, or saves stuck waiting
  writes      saves the Hermes plugin gave up on (errors.log, unsent-retains)
  embeddings  which model embeds (setup wizard › Memory), whether its endpoint answers,
              and a change of model in progress or failed
  client      the memory client the GATEWAY imports (from the agent itself, via the
              relay) against the version the image pins
  probe       (one-shot only) save a code word into a scratch bank and find it again
"""
from __future__ import annotations

import json
import os
import uuid
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, List, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))
import embedlib  # noqa: E402  (stdlib only)

HOME = Path(os.environ.get("HERMES_HOME") or "/opt/data")
STATE_DIR = Path(os.environ.get("PARLEY_HEALTH_STATE_DIR") or HOME / "logs" / "health")
MEM_URL = "http://127.0.0.1:%s" % (os.environ.get("PARLEY_MEMORY_PORT") or "8765")
# Only an explicit target: the box sets it (env.sh; the plugin's Health > Run
# passes its own address). Never a guessed loopback port — on a host running
# another gateway that port is that gateway, and its pushes reach real phones
# (2026-12-31, the backup tool). Unset = no relay read, no push.
PLATFORM_URL = (os.environ.get("PARLEY_PLATFORM_URL") or "").strip().rstrip("/")
NAME = "memory"
# Each probe saves into a bank of its own, made for it and deleted by it (review
# finding 12: a fixed name deleted whatever bank happened to be called that).
PROBE_BANK_PREFIX = "parley-health-probe-"
STUCK_S = 30 * 60
RECENT_S = 2 * 3600

Result = Tuple[str, str, str]  # (OK|WARN|FAIL, id, detail)


def _env_file_value(key: str) -> str:
    value = os.environ.get(key, "")
    try:
        for line in (HOME / ".env").read_text().splitlines():
            if line.startswith(key + "="):
                value = line[len(key) + 1:].strip()  # last one wins, like env.sh
    except OSError:
        pass
    return value


def _token() -> str:
    return os.environ.get("PARLEY_PLATFORM_TOKEN") or _env_file_value("PARLEY_PLATFORM_TOKEN")


def _http(method: str, url: str, body: Any = None, token: str = "", timeout: float = 10) -> Tuple[int, Any]:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            code = r.status
    except urllib.error.HTTPError as e:
        raw, code = e.read(), e.code
    try:
        return code, json.loads(raw or b"null")
    except ValueError:
        return code, raw.decode(errors="replace")[:300]


def _ago(ts: Optional[float]) -> str:
    if not ts:
        return "never"
    s = max(0, int(time.time() - ts))
    return f"{s}s ago" if s < 120 else f"{s // 60} min ago" if s < 7200 else f"{s // 3600} h ago"


def _iso_ts(text: Optional[str]) -> Optional[float]:
    if not text:
        return None
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def bank_id() -> str:
    try:
        return json.loads((HOME / "hindsight" / "config.json").read_text()).get("bank_id") or "hermes"
    except Exception:
        return "hermes"


def check_server() -> Result:
    try:
        code, body = _http("GET", MEM_URL + "/health", timeout=5)
    except Exception as e:
        return "FAIL", "server", f"memory server not answering on {MEM_URL} ({e.__class__.__name__}) — see docker logs, [memory]"
    if code != 200:
        return "FAIL", "server", f"memory server unhealthy ({code}): {str(body)[:200]}"
    version = ""
    try:
        _, v = _http("GET", MEM_URL + "/version", timeout=5)
        version = f" (hindsight {v.get('api_version')})" if isinstance(v, dict) else ""
    except Exception:
        pass
    return "OK", "server", f"memory server and database up{version}"


def server_version() -> str:
    try:
        _, v = _http("GET", MEM_URL + "/version", timeout=5)
        return str(v.get("api_version") or "") if isinstance(v, dict) else ""
    except Exception:
        return ""


def relay_status() -> Optional[dict]:
    if not PLATFORM_URL:
        return None
    try:
        code, body = _http("GET", PLATFORM_URL + "/v1/llm/status", token=_token(), timeout=5)
    except Exception:
        return None
    return body if code == 200 and isinstance(body, dict) else None


def check_model(st: Optional[dict]) -> Result:
    if st is None and not PLATFORM_URL:
        return "WARN", "model", "PARLEY_PLATFORM_URL is not set — cannot ask the agent which model extraction uses"
    if st is None:
        return "WARN", "model", "the agent is not answering (gateway starting?) — extraction cannot run"
    model = (st.get("connected") or {}).get("model")
    if st.get("ready") is False or not model:
        return "OK", "model", "no model connected yet — memory is idle until one is (Settings > Agent)"
    return "OK", "model", f"extraction uses the agent's model: {model}"


def check_extraction(st: Optional[dict]) -> Result:
    if st is None:
        return "WARN", "extraction", "relay status unavailable"
    ok_at, err_at = st.get("last_ok_at"), st.get("last_error_at")
    counts = f"{st.get('calls_ok', 0)} ok / {st.get('calls_failed', 0)} failed since the agent started"
    if err_at and (not ok_at or err_at > ok_at):
        level = "FAIL" if time.time() - err_at < RECENT_S else "WARN"
        return level, "extraction", f"last model call FAILED {_ago(err_at)}: {st.get('last_error')} ({counts})"
    if not ok_at:
        return "OK", "extraction", f"no extraction calls yet ({counts})"
    return "OK", "extraction", f"last model call ok {_ago(ok_at)}, {st.get('last_ms')} ms ({counts})"


def check_saves(bank: str) -> Result:
    try:
        code, body = _http("GET", f"{MEM_URL}/v1/default/banks/{bank}/operations?type=retain&limit=50", timeout=10)
    except Exception as e:
        return "WARN", "saves", f"could not list saves ({e.__class__.__name__})"
    if code == 404:
        return "OK", "saves", f"bank {bank} has no memories yet"
    if code != 200 or not isinstance(body, dict):
        return "WARN", "saves", f"could not list saves ({code})"
    ops = body.get("operations") or []
    if not ops:
        return "OK", "saves", f"no saves yet in bank {bank}"
    now = time.time()
    done = [o for o in ops if o.get("status") == "completed"]
    failed = [o for o in ops if o.get("status") == "failed"]
    stuck = [o for o in ops if o.get("status") in ("pending", "processing")
             and now - (_iso_ts(o.get("created_at")) or now) > STUCK_S]
    latest = ops[0]
    summary = f"{len(done)} done, {len(failed)} failed of the last {len(ops)} in bank {bank}"
    if latest.get("status") == "failed":
        return "FAIL", "saves", f"latest save FAILED ({_ago(_iso_ts(latest.get('created_at')))}): {(latest.get('error_message') or '')[:200]} — {summary}"
    if stuck:
        return "WARN", "saves", f"{len(stuck)} saves waiting over {STUCK_S // 60} min — {summary}"
    last_ok = _iso_ts(done[0].get("created_at")) if done else None
    return "OK", "saves", f"last save completed {_ago(last_ok)}; {summary}"


def check_writes() -> Result:
    """Saves the Hermes plugin dropped before they reached the server (a 4xx from a
    server/plugin version skew looked like this for two days on the reference install)."""
    since = time.time() - 86400
    drops: List[str] = []
    for name in ("errors.log", "agent.log"):
        try:
            for line in (HOME / "logs" / name).read_text(errors="replace").splitlines()[-5000:]:
                if "Hindsight retain failed" in line:
                    ts = _iso_ts(line[:19].replace(" ", "T") + "+00:00") or 0
                    if ts >= since:
                        drops.append(line.strip())
        except OSError:
            pass
        if drops:
            break
    unsent = HOME / "hindsight" / "unsent-retains"
    waiting = len(list(unsent.glob("*"))) if unsent.is_dir() else 0
    if drops:
        return "FAIL", "writes", f"{len(drops)} saves dropped by the agent in 24 h, latest: {drops[-1][-200:]}"
    if waiting:
        return "WARN", "writes", f"{waiting} saves queued on disk, not yet accepted by the memory server"
    return "OK", "writes", "no saves dropped by the agent in 24 h"


def check_embeddings() -> Result:
    spec = embedlib.active_spec()
    pub = embedlib.public_spec(spec) or {}
    what = f"{pub.get('label')} · {pub.get('model')} · {pub.get('dims')} dims"
    job = embedlib.read_json(embedlib.JOB_FILE) or {}
    target = (embedlib.public_spec(job.get("target")) or {}).get("label")
    if job.get("phase") in ("queued", "download", "starting", "staging", "swapping"):
        p = job.get("progress") or {}
        done = f" ({p.get('done', 0):,}/{p.get('total', 0):,})" if job.get("phase") == "staging" else ""
        return "OK", "embeddings", f"{what}; changing to {target}: {job.get('phase')}{done}"
    if job.get("phase") == "failed" and time.time() - float(job.get("finished_at") or 0) < 86400:
        return "WARN", "embeddings", f"{what}; the change to {target} FAILED: {job.get('error')}"
    if spec.get("option") == "gpu" and not embedlib.model_verified():
        return "FAIL", "embeddings", f"{what}: the model file is missing or unverified — choose the GPU option again to download it"
    if spec.get("option") != "cpu":
        try:
            code, body = _http("GET", f"http://127.0.0.1:{embedlib.EMBED_PORT}/health", timeout=5)
        except Exception as e:
            return "FAIL", "embeddings", f"{what}: the embedding proxy is not answering ({e.__class__.__name__})"
        if code != 200:
            err = body.get("last_error") if isinstance(body, dict) else body
            up = " (the GPU server is down)" if isinstance(body, dict) and body.get("upstream_up") is False else ""
            return "FAIL", "embeddings", f"{what}: embedding is failing{up}: {str(err)[:200]}"
        n = body.get("texts", 0) if isinstance(body, dict) else 0
        return "OK", "embeddings", f"{what}; {n:,} texts embedded since the proxy started"
    return "OK", "embeddings", f"{what} (inside the memory server)"


def check_client(st: Optional[dict], server_version: str) -> Result:
    """The client the gateway itself imports — the agent reports it through the relay
    (a client/server skew once dropped every save for two days on the reference install)."""
    pin = os.environ.get("PARLEY_HINDSIGHT_CLIENT_PIN", "")
    mc = (st or {}).get("memory_client")
    if not isinstance(mc, dict):
        return "WARN", "client", "the agent did not report its memory client (gateway starting, or an older Parley plugin)"
    have = mc.get("hindsight-client")
    srv = f"; server {server_version}" if server_version else ""
    if not have:
        return "FAIL", "client", f"the gateway has no hindsight-client package — the memory provider cannot save{srv}"
    if pin and have != pin:
        return "WARN", "client", (f"the gateway imports hindsight-client {have}, the image pins {pin}{srv} — "
                                  "Hermes rebuilt its plugin environment without the pin?")
    where = " (imported)" if mc.get("loaded_from") else " (not imported yet)"
    site = str(mc.get("client_site") or "")
    env = " from Hermes' plugin environment" if "/installs/" in site else (f" from {site}" if site else "")
    return "OK", "client", f"the gateway imports hindsight-client {have}{env}{where}{', as pinned' if pin else ''}{srv}"


def probe() -> Result:
    """Save a code word into a scratch bank and recall it: extraction (model), embeddings,
    database and search in one round trip. Costs one small extraction call. The bank is
    new (a random name nobody else uses) and only a bank this call created is deleted."""
    bank = PROBE_BANK_PREFIX + uuid.uuid4().hex[:12]
    if bank == bank_id():      # 48 random bits: never, but a probe must not touch the agent's bank
        return "WARN", "probe", "skipped: the probe's scratch bank name collided with the agent's bank"
    try:
        return _probe(bank)
    finally:
        try:
            _http("DELETE", f"{MEM_URL}/v1/default/banks/{bank}", timeout=30)
        except Exception:
            pass


def _probe(bank: str) -> Result:
    code_word = "amber-%s-%04d" % (time.strftime("%H%M%S"), os.getpid() % 10000)
    content = (f"User: Please remember this for the box's health log: today the memory probe code word is "
               f"{code_word}. It replaces any earlier code word.\nAssistant: Noted. The memory probe code word is now {code_word}.")
    t0 = time.monotonic()
    code, out = _http("POST", f"{MEM_URL}/v1/default/banks/{bank}/memories",
                      {"items": [{"content": content, "context": "health-probe"}], "async": False}, timeout=300)
    retain_s = time.monotonic() - t0
    if code != 200 or not (isinstance(out, dict) and out.get("success")):
        return "FAIL", "probe", f"saving a test memory FAILED ({code}): {str(out)[:200]}"
    t1 = time.monotonic()
    code, rec = _http("POST", f"{MEM_URL}/v1/default/banks/{bank}/memories/recall",
                      {"query": "What is the memory probe code word?", "budget": "low"}, timeout=120)
    recall_s = time.monotonic() - t1
    text = json.dumps(rec)
    if code != 200:
        return "FAIL", "probe", f"saved, but recall FAILED ({code}): {text[:200]}"
    if code_word not in text:
        # Hindsight answers success even when every extraction call failed (it stores 0
        # facts): the relay's own record says why.
        st = relay_status() or {}
        why = f"; last model error: {st.get('last_error')}" if st.get("last_error") else ""
        return "FAIL", "probe", (f"saved in {retain_s:.1f}s but recall did not find the code word — extraction "
                                 f"stored nothing{why}")
    return "OK", "probe", f"saved and recalled a test memory (save {retain_s:.1f}s, recall {recall_s:.2f}s)"


def run(deep: bool) -> Tuple[str, str]:
    results: List[Result] = [check_server()]
    server_up = results[0][0] == "OK"
    st = relay_status()
    model_connected = bool(st and st.get("ready") is not False and (st.get("connected") or {}).get("model"))
    probed: List[Result] = []
    if deep and server_up and model_connected:
        # First, so the extraction line below reports the call the probe just made.
        try:
            probed.append(probe())
        except Exception as e:
            probed.append(("FAIL", "probe", f"probe crashed: {e.__class__.__name__}: {e}"))
        st = relay_status() or st
    results += [check_model(st), check_extraction(st)]
    if server_up:
        results.append(check_saves(bank_id()))
    results.append(check_writes())
    results.append(check_embeddings())
    results.append(check_client(st, server_version() if server_up else ""))
    results += probed
    worst = "FAIL" if any(r[0] == "FAIL" for r in results) else "WARN" if any(r[0] == "WARN" for r in results) else "OK"
    icon = {"OK": "✅", "WARN": "🟡", "FAIL": "🔴"}[worst]
    n = {s: sum(1 for r in results if r[0] == s) for s in ("FAIL", "WARN", "OK")}
    lines = [f"{icon} memory health — {time.strftime('%Y-%m-%d %H:%M')} — {n['FAIL']} FAIL · {n['WARN']} WARN · {n['OK']} OK"]
    for level in ("FAIL", "WARN", "OK"):
        lines += [f"{level:<4} {rid} — {detail}" for lv, rid, detail in results if lv == level]
    return worst, "\n".join(lines) + "\n"


def write_state(worst: str, report: str) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = STATE_DIR / f".{NAME}.report.tmp"
    tmp.write_text(report)
    tmp.replace(STATE_DIR / f"{NAME}.report.txt")
    (STATE_DIR / f"{NAME}.last-run").write_text(f"{int(time.time())} {worst}\n")


def alert_on_transition(worst: str, report: str) -> None:
    """One push when memory goes to FAIL (not every 15 min while it stays there)."""
    marker = STATE_DIR / f"{NAME}.alerted"
    if worst != "FAIL":
        marker.unlink(missing_ok=True)
        return
    if marker.exists():
        return
    if not PLATFORM_URL:
        print("[memory-watch] memory is failing; no push sent (PARLEY_PLATFORM_URL is not set: "
              "not running inside the box)", file=sys.stderr)
        return
    first = next((ln for ln in report.splitlines() if ln.startswith("FAIL")), "memory check failed")
    try:
        code, _ = _http("POST", PLATFORM_URL + "/v1/push/system", {"title": "Memory is not saving", "body": first[5:][:240],
                                                                   "tag": "parley-memory"}, token=_token(), timeout=10)
    except Exception as e:
        print(f"[memory-watch] push failed: {e.__class__.__name__}", file=sys.stderr)
        return
    if 200 <= code < 300:
        marker.write_text(str(int(time.time())))   # only a delivered alert counts (finding 14)
    else:
        print(f"[memory-watch] push failed: HTTP {code}; trying again at the next check", file=sys.stderr)


def main(argv: List[str]) -> int:
    if "--watch" in argv:
        interval = int(argv[argv.index("--watch") + 1]) if len(argv) > argv.index("--watch") + 1 else 900
        time.sleep(min(120, interval))  # let the server and the gateway come up first
        while True:
            try:
                worst, report = run(deep=False)
                write_state(worst, report)
                alert_on_transition(worst, report)
                if worst != "OK":
                    print(report, end="", flush=True)
            except Exception as e:  # never let the watcher die quietly
                print(f"[memory-watch] check crashed: {e.__class__.__name__}: {e}", flush=True)
            time.sleep(interval)
    worst, report = run(deep="--no-probe" not in argv)
    write_state(worst, report)
    if "--no-alert" not in argv:
        alert_on_transition(worst, report)
    print(report, end="")
    return {"OK": 0, "WARN": 1, "FAIL": 2}[worst]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
