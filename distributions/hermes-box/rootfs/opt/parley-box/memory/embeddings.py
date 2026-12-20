"""The box's memory-embedding tool: what the setup wizard's Memory step and
Settings › Agent › Memory show, choosing another embedding model, and the
background job that downloads a model and re-indexes the memories.

  embeddings.py status --json      the catalogue + what is in use + the bank + any change in progress
  embeddings.py choose             (JSON on stdin) start a change; may answer needs_confirm first
  embeddings.py cancel             stop a change that has not reached its swap
  embeddings.py env                shell exports for the memory server (memory/run sources them)
  embeddings.py job-loop           the s6 service memory-job: runs changes, resumes them after a restart
  embeddings.py gpu-serve          the s6 service memory-gpu: llama.cpp when the GPU option is wanted
  embeddings.py self-test          build-time check against the installed memory server's code

Runs on the memory server's own Python (asyncpg; sentence-transformers for the
CPU model). The proxy only fronts it (proxy/parley/memoryEmbeddings.ts); the
design is in distributions/hermes-box/README.md, "Memory" › "Choosing the embedding model".

A change of model is a job, written to memory/embedding-job.json and run by
memory-job, so it survives the browser closing and the box restarting:

  download   (GPU only) the GGUF, resumable, checked against its pinned sha256
  starting   the new endpoint answers, with the expected number of dimensions
  staging    (when the bank has memories made by another model) every memory is
             embedded again into a side table, parley_embed_stage, while the
             memory server keeps serving recall from the OLD vectors; resumable
  swapping   the memory server stops; rows added or changed since staging are
             caught up; ONE transaction drops the vector indexes, changes the
             column's dimension, fills it from the stage table, rebuilds the
             indexes and records the model in parley_box_embedding; the choice
             file follows; the memory server starts on the new model
  done | failed | cancelled

Failure before the swap's commit leaves memory exactly as it was. The marker
table is written in the same transaction as the vectors, so after a crash
between the commit and the choice file `env` sees which model the vectors are
from and finishes the job's last step.
"""
from __future__ import annotations

import asyncio
import contextlib
import fcntl
import hashlib
import hmac
import json
import os
import secrets
import shlex
import shutil
import signal
import sys
import time
import urllib.parse
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))
import embedlib as L  # noqa: E402

DB_PORT = os.environ.get("PARLEY_MEMORY_DB_PORT") or "8766"
# Held from a change's swap until its choice file follows; backup.py takes it around
# its database dump so a snapshot pairs the vectors with their own model (finding 5).
SWAP_LOCK = L.MEM_DIR / ".swap.lock"
# Serialises admitting a change (finding 10).
CHOOSE_LOCK = L.MEM_DIR / ".choose.lock"
# A rebuild that would send the memories somewhere new waits for the person's
# confirmation, bound to this server-issued choice (finding 3).
PENDING_FILE = L.MEM_DIR / "embedding-pending.json"
PENDING_TTL_S = 15 * 60
MEM_PORT = os.environ.get("PARLEY_MEMORY_PORT") or "8765"
CANCEL_FILE = L.MEM_DIR / "embedding-job.cancel"
STAGE = "parley_embed_stage"
MARKER = "parley_box_embedding"
ACTIVE_PHASES = ("queued", "download", "starting", "staging", "swapping")
KNOWN_TABLES = ("memory_units", "mental_models")
BATCH = int(os.environ.get("PARLEY_MEMORY_REINDEX_BATCH") or 32)
EX_USER = 3


class UserError(Exception):
    """A sentence for the person; the tool prints it as {ok:false, error} and exits 3."""


class Cancelled(Exception):
    pass


def memory_enabled() -> bool:
    return (os.environ.get("PARLEY_BOX_MEMORY") or "on").strip().lower() not in ("0", "off", "false", "no")


def managed_by_env() -> bool:
    """box.env sets the memory server's embedding provider itself: that wins, and
    the browser cannot choose (memory/env.sh marks it for the memory services)."""
    if "PARLEY_EMBEDDINGS_FROM_ENV" in os.environ:
        return os.environ["PARLEY_EMBEDDINGS_FROM_ENV"] == "1"
    return bool(os.environ.get("HINDSIGHT_API_EMBEDDINGS_PROVIDER"))


ENV_NOTE = "Set in box.env (HINDSIGHT_API_EMBEDDINGS_PROVIDER); remove it there to choose here."


def _now() -> int:
    return int(time.time())


def _about(seconds: float) -> str:
    s = max(0, int(seconds))
    if s < 90:
        return "under a minute" if s < 50 else "about a minute"
    if s < 3600:
        return f"about {round(s / 60)} minutes"
    h = s / 3600
    return f"about {h:.1f} hours" if h < 10 else f"about {round(h)} hours"


# ── the database ─────────────────────────────────────────────────────────

def _db_password() -> str:
    try:
        return (L.MEM_DIR / "db-password").read_text().strip()
    except OSError:
        return ""


async def db_connect():
    import asyncpg
    return await asyncpg.connect(host="127.0.0.1", port=int(DB_PORT), user="hindsight", database="hindsight",
                                 password=_db_password(), timeout=10)


async def _exists(conn, table: str) -> bool:
    return bool(await conn.fetchval("SELECT to_regclass($1) IS NOT NULL", f"public.{table}"))


async def _column_dims(conn, table: str) -> Optional[int]:
    v = await conn.fetchval(
        "SELECT a.atttypmod FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid "
        "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = $1 "
        "AND a.attname = 'embedding' AND NOT a.attisdropped", table)
    return int(v) if v and v > 0 else None


async def vector_tables(conn) -> List[str]:
    rows = await conn.fetch(
        "SELECT c.relname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid "
        "JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid "
        "WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attname = 'embedding' AND t.typname = 'vector' "
        "AND NOT a.attisdropped AND c.relname NOT LIKE 'parley\\_%' ORDER BY c.relname")
    return [r["relname"] for r in rows]


async def db_info(conn) -> Dict[str, Any]:
    """The bank as the database has it: how many memories carry a vector, the
    column's dimension, and which model the box recorded for them (if any)."""
    if not await _exists(conn, "memory_units"):
        return {"memories": 0, "dims": None, "marker": None, "tables": []}
    tables = await vector_tables(conn)
    count = 0
    for t in tables:
        count += int(await conn.fetchval(f'SELECT count(*) FROM public."{t}" WHERE embedding IS NOT NULL'))
    marker = None
    if await _exists(conn, MARKER):
        marker = await conn.fetchval(f"SELECT spec_key FROM public.{MARKER} WHERE id = 1")
    return {"memories": count, "dims": await _column_dims(conn, "memory_units"), "marker": marker, "tables": tables}


def db_info_sync() -> Tuple[Optional[Dict[str, Any]], str]:
    async def go():
        conn = await db_connect()
        try:
            return await db_info(conn)
        finally:
            await conn.close()
    try:
        return asyncio.run(go()), ""
    except Exception as e:  # the database may be down; status still answers
        return None, f"{e.__class__.__name__}: {str(e)[:160]}"


def vectors_from(info: Dict[str, Any], active: dict) -> Optional[str]:
    """Which model's vectors the bank holds: the marker the box wrote, else (an
    empty bank) the active choice, else unknown. A matching dimension proves
    nothing — two models can both make 384-dimension vectors in different spaces
    (review finding 11) — so an unmarked bank with vectors is of unknown origin
    (brought in from another install, or a box from before markers) until the
    person keeps or re-indexes it. The job loop marks a bank while it is still
    empty (mark_native), so a box's own bank is never unknown."""
    if info.get("marker"):
        return info["marker"]
    if not info.get("memories"):
        return active["key"]
    return None


# ── locks ────────────────────────────────────────────────────────────────

@contextlib.contextmanager
def file_lock(path: Path, wait_s: float = 600):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    deadline = time.monotonic() + wait_s
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise RuntimeError(f"{path.name} is held by another process")
                time.sleep(0.5)
        yield
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


# ── the job file ─────────────────────────────────────────────────────────

def read_job() -> Optional[dict]:
    return L.read_json(L.JOB_FILE)


def job_active(job: Optional[dict]) -> bool:
    return bool(job) and job.get("phase") in ACTIVE_PHASES


class Superseded(Exception):
    """The job file now holds another change: this one must not overwrite it."""


def save_job(job: dict) -> None:
    on_disk = read_job()
    if on_disk and job.get("id") and on_disk.get("id") not in (None, job.get("id")) and job_active(on_disk):
        raise Superseded(f"another change ({on_disk.get('id')}) holds the job file")
    job["updated_at"] = _now()
    L.write_json(L.JOB_FILE, job)


def public_job(job: Optional[dict]) -> Optional[dict]:
    if not job:
        return None
    p = dict(job.get("progress") or {})
    out = {"id": job.get("id"), "phase": job.get("phase"), "mode": job.get("mode"),
           "target": L.public_spec(job.get("target")), "previous": L.public_spec(job.get("previous")),
           "created_at": job.get("created_at"), "updated_at": job.get("updated_at"),
           "finished_at": job.get("finished_at"), "error": job.get("error"), "message": job.get("message"),
           "progress": p}
    if job.get("phase") == "staging" and p.get("rate") and p.get("total"):
        out["eta_s"] = int(max(0, p["total"] - p.get("done", 0)) / max(p["rate"], 0.01))
    if job.get("phase") == "download" and p.get("bytes_rate") and p.get("bytes_total"):
        out["eta_s"] = int(max(0, p["bytes_total"] - p.get("bytes", 0)) / max(p["bytes_rate"], 1))
    return out


# ── the catalogue ────────────────────────────────────────────────────────

def _field(name: str, label: str, type_: str, required: bool, placeholder: str = "", help_url: str = "") -> dict:
    f = {"name": name, "label": label, "type": type_, "required": required}
    if placeholder:
        f["placeholder"] = placeholder
    if help_url:
        f["help_url"] = help_url
    return f


def catalogue(active: dict, job: Optional[dict], gpu: dict) -> List[dict]:
    target = (job or {}).get("target") if job_active(job) else None

    def state(option_id: str) -> Optional[str]:
        if target and target.get("option") == option_id:
            return "pending"
        return "current" if active.get("option") == option_id else None

    recommended = "gpu" if gpu.get("usable") else "cpu"
    g = L.GPU_MODEL
    opts: List[dict] = [
        {"id": "cpu", "group": "this-computer", "label": "On this computer (CPU)", "kind": "endpoint", "fields": [],
         "description": f"{L.CPU_MODEL}, built into the box: nothing leaves this computer. English, {L.CPU_DIMS} dimensions.",
         "available": True, "dims": L.CPU_DIMS, "model": L.CPU_MODEL},
        {"id": "gpu", "group": "this-computer", "label": "On this computer (GPU)", "kind": "endpoint", "fields": [],
         "description": (f"{g['label']} on your graphics card, shortened to {g['dims']} dimensions: better recall, "
                         f"many languages. Downloads a {L.human_size(g['size'])} model once."),
         "available": bool(gpu.get("usable")), "dims": g["dims"], "model": g["label"],
         **({"note": gpu.get("name") or "GPU found"} if gpu.get("usable") else
            {"note": "No usable GPU" if not gpu.get("visible") else "GPU not usable yet",
             "caveats": [gpu.get("detail") or "No NVIDIA GPU is visible to the box."]})},
        {"id": "server", "group": "elsewhere", "label": "An embedding server you already run", "kind": "endpoint",
         "description": "Any OpenAI-compatible /embeddings endpoint: llama.cpp, Ollama, vLLM, text-embeddings-inference, "
                        "another machine's embedding router.",
         "fields": [
             _field("base_url", "Base URL", "url", True, "http://127.0.0.1:8012/v1"),
             _field("model", "Model", "text", True, "qwen3-embedding-4b"),
             _field("api_key", "API key (optional)", "secret", False),
             _field("dimensions", "Dimensions (optional)", "text", False, "read from the server"),
         ],
         "caveats": [f"At most {L.MAX_DIMS} dimensions (the memory index's limit). The text of your memories is sent to this server."],
         "available": True},
    ]
    for pid, c in L.CLOUD.items():
        env_name, _ = L.saved_key_for(pid)
        opts.append({
            "id": pid, "group": "cloud", "label": c["label"], "kind": "api-key",
            "description": f"{c['label']}'s embedding API. The text of your memories and of each recall is sent to {c['label']}.",
            "fields": [_field("api_key", f"{c['label']} API key", "secret", True, help_url=c["help_url"])],
            "model_choices": [m["id"] for m in c["models"]], "default_model": c["models"][0]["id"],
            "available": True, "key_saved": bool(env_name),
        })
    for o in opts:
        o["state"] = state(o["id"])
        o["recommended"] = o["id"] == recommended
        if managed_by_env():
            o.update(available=False, note=ENV_NOTE, state=None, recommended=False)
    return opts


def status() -> Dict[str, Any]:
    active = L.active_spec()
    job = read_job()
    gpu = L.detect_gpu()
    out: Dict[str, Any] = {"available": True, "enabled": memory_enabled(), "managed_by_env": managed_by_env(),
                           "active": L.public_spec(active),
                           "gpu": {k: gpu.get(k) for k in ("visible", "usable", "name", "detail")},
                           "job": public_job(job), "options": catalogue(active, job, gpu)}
    info, err = db_info_sync() if memory_enabled() else (None, "memory is off")
    if info is None:
        out["bank"] = {"memories": None, "dims": None, "error": err}
    else:
        frm = vectors_from(info, active)
        out["bank"] = {"memories": info["memories"], "dims": info["dims"],
                       # The vectors in the bank are not from the model in use (a bank brought
                       # in from another install, or a change that did not finish).
                       "mismatch": info["memories"] > 0 and frm != active["key"]}
    if L.active_spec().get("option") == "gpu" and not L.model_verified():
        out["warning"] = "The GPU model file is missing; memory cannot embed until it is downloaded again (choose the GPU option)."
    return out


# ── choosing ─────────────────────────────────────────────────────────────

def _valid_url(u: str) -> str:
    u = (u or "").strip()
    p = urllib.parse.urlparse(u)
    if p.scheme not in ("http", "https") or not p.netloc or any(c.isspace() for c in u):
        raise UserError("Base URL must start with http:// or https://")
    if p.username or p.password or "@" in p.netloc:
        raise UserError("Put the key in the API key field, not in the Base URL")
    if p.query or p.fragment:
        raise UserError("The Base URL cannot carry a query string (put a key in the API key field)")
    return u.rstrip("/")


SAMPLE = ["The memory server checks the embedding endpoint.",
          "Alice moved to Lisbon in March 2026 and works on robot arms. [Alice, Lisbon]",
          "Bob prefers tea to coffee.", "Meeting notes: ship the box on Friday."] * 4


def _rate_probe(spec: dict) -> float:
    t = time.monotonic()
    L.embed(spec, SAMPLE, timeout=60)
    return len(SAMPLE) / max(time.monotonic() - t, 0.01)


def target_for(req: dict) -> Tuple[dict, float]:
    """The spec a request asks for, checked against the real endpoint where
    there is one; and texts/s for the re-index estimate."""
    opt = str(req.get("option_id") or "")
    vals = req.get("values") if isinstance(req.get("values"), dict) else {}
    vals = {k: str(v).strip() for k, v in vals.items() if isinstance(v, (str, int))}
    model = str(req.get("model") or vals.get("model") or "").strip()
    if opt == "cpu":
        return L.cpu_spec(), L.NOMINAL_RATE["cpu"]
    if opt == "gpu":
        gpu = L.detect_gpu(max_age_s=0)
        if not gpu.get("usable"):
            raise UserError(gpu.get("detail") or "No usable GPU is visible to the box.")
        return L.gpu_spec(), L.NOMINAL_RATE["gpu"]
    if opt == "server":
        base = _valid_url(vals.get("base_url", ""))
        if not model:
            raise UserError("Model is required")
        key = vals.get("api_key", "")
        want = vals.get("dimensions", "")
        if want and not want.isdigit():
            raise UserError("Dimensions must be a whole number")
        want_n = int(want) if want else None
        if want_n is not None and not (1 <= want_n <= L.MAX_DIMS):
            raise UserError(f"Dimensions must be between 1 and {L.MAX_DIMS}")
        try:
            native = len(L.embed_raw(base, model, ["dimension probe"], key, None, timeout=30)[0])
        except L.EmbedError as e:
            raise UserError(f"The server did not embed a test sentence: {L.redact(e, key)}")
        send = False
        if want_n is None:
            dims = native
        elif want_n == native:
            dims = native
        else:
            try:
                got = len(L.embed_raw(base, model, ["dimension probe"], key, want_n, timeout=30)[0])
            except L.EmbedError as e:
                raise UserError(f"The server returns {native}-dimension vectors and refused {want_n}: {L.redact(e, key)}")
            if got != want_n:
                raise UserError(f"The server returns {native}-dimension vectors and ignores a request for {want_n}. "
                                f"Leave Dimensions empty, or have the server shorten its vectors.")
            dims, send = want_n, True
        if dims > L.MAX_DIMS:
            raise UserError(f"The server returns {dims}-dimension vectors; memory's index holds at most {L.MAX_DIMS}. "
                            f"Enter {L.MAX_DIMS} (or less) in Dimensions if the server can shorten its vectors "
                            f"(OpenAI-style `dimensions`), or put a router in front that truncates them.")
        spec = L.server_spec(base, model, dims, send, key)
    elif opt in L.CLOUD:
        c = L.CLOUD[opt]
        model = model or c["models"][0]["id"]
        if model not in [m["id"] for m in c["models"]]:
            raise UserError(f"{c['label']}: unknown model {model}")
        key = vals.get("api_key", "")
        if key:
            spec = L.cloud_spec(opt, model, api_key=key)
        else:
            env_name, saved = L.saved_key_for(opt)
            if not saved:
                raise UserError(f"{c['label']} API key is required")
            spec = L.cloud_spec(opt, model, key_env=env_name)
    else:
        raise UserError("unknown option")
    try:
        rate = _rate_probe(spec)
    except L.EmbedError as e:
        raise UserError(f"{L.label_of(spec)} did not embed a test sentence: {L.redact(e, L.upstream_key(spec))}")
    return spec, rate


def _fingerprint(spec: dict) -> str:
    """Everything that decides where memories go and as whom: the model, the
    endpoint, and the key (hashed; never stored)."""
    up = spec.get("upstream") or {}
    raw = json.dumps({"key": spec.get("key"), "base_url": up.get("base_url"), "key_env": up.get("key_env"),
                      "api_key": hashlib.sha256(L.upstream_key(spec).encode()).hexdigest()}, sort_keys=True)
    return hashlib.sha256(raw.encode()).hexdigest()


def _issue_pending(target: dict, kind: str) -> str:
    token = secrets.token_urlsafe(18)
    L.write_json(PENDING_FILE, {"token": token, "fp": _fingerprint(target), "kind": kind,
                                "expires_at": _now() + PENDING_TTL_S})
    return token


def _take_pending(token: Any, target: dict, kind: str) -> bool:
    """True (and the pending choice used up) when `token` is the one this server
    issued for exactly this target and question, and it has not expired."""
    p = L.read_json(PENDING_FILE) or {}
    if not isinstance(token, str) or not token or not p.get("token"):
        return False
    ok = (hmac.compare_digest(str(p["token"]), token) and p.get("fp") == _fingerprint(target)
          and p.get("kind") == kind and int(p.get("expires_at") or 0) >= _now())
    if ok:
        PENDING_FILE.unlink(missing_ok=True)
    return ok


def choose(req: dict) -> Dict[str, Any]:
    if not memory_enabled():
        raise UserError("Memory is off on this box (PARLEY_BOX_MEMORY=off).")
    if managed_by_env():
        raise UserError(ENV_NOTE)
    if job_active(read_job()):
        raise UserError("A memory change is already in progress. Wait for it, or cancel it in Settings › Agent › Memory.")
    target, rate = target_for(req)          # probes the endpoint: may take a while, so outside the lock
    try:
        with file_lock(CHOOSE_LOCK, wait_s=200):
            return _admit(req, target, rate)
    except RuntimeError as e:
        raise UserError(f"Another change of memory model is being started ({e}); try again.")


def _admit(req: dict, target: dict, rate: float) -> Dict[str, Any]:
    """Under CHOOSE_LOCK: everything checked again against the state NOW (another
    device may have started a change while this one probed — finding 10)."""
    if job_active(read_job()):
        raise UserError("A memory change is already in progress. Wait for it, or cancel it in Settings › Agent › Memory.")
    active = L.active_spec()
    info, err = db_info_sync()
    if info is None:
        raise UserError(f"The memory database is not answering, so nothing was changed ({err}).")
    frm = vectors_from(info, active)
    n = info["memories"]
    decision = str(req.get("reindex") or "auto")
    confirm = req.get("confirm")

    need_model = target["option"] == "gpu" and not L.model_verified()
    if target["key"] == active["key"] and (n == 0 or frm == active["key"]) and not need_model:
        if target != active:                       # e.g. a new key for the same model
            L.set_active(target)
            bounce("embed_proxy.py")
            return {"ok": True, "changed": False, "message": f"{L.label_of(target)}: key updated."}
        return {"ok": True, "changed": False, "message": f"Memory already uses {L.label_of(target)}."}

    eta = n / max(rate, 0.1)
    if target["key"] == active["key"] and (n == 0 or frm == active["key"]):
        mode = "keep"                              # same model, its file missing (a restored box): download it
    elif n == 0:
        mode = "switch"                            # nothing to keep: the column may change shape
    elif frm == target["key"]:
        mode = "keep"                              # the vectors are already this model's
    elif frm is None and info["dims"] == target["dims"]:
        # The decision must answer THIS server's question for THIS target (finding 3):
        # a request that merely says reindex=keep|rebuild gets the question instead.
        if decision not in ("keep", "rebuild") or not _take_pending(confirm, target, "adopt"):
            return {"ok": False, "needs_confirm": {
                "kind": "adopt", "count": n, "dims": info["dims"], "eta_s": int(eta),
                "confirm": _issue_pending(target, "adopt"),
                "message": (f"Your {n:,} memories are stored as {info['dims']}-dimension vectors from a model this box "
                            f"did not record (another install, or before this box kept track). If they were made "
                            f"with this same model, keep them as they are. Otherwise re-index them with "
                            f"{L.label_of(target)} ({_about(eta)})."),
                "actions": [{"id": "keep", "label": "Keep them as they are", "primary": True},
                            {"id": "rebuild", "label": "Re-index them"}]}}
        mode = "keep" if decision == "keep" else "reindex"
    else:
        if decision != "rebuild" or not _take_pending(confirm, target, "reindex"):
            return {"ok": False, "needs_confirm": {
                "kind": "reindex", "count": n, "eta_s": int(eta),
                "confirm": _issue_pending(target, "reindex"),
                "message": (f"{n:,} memories will be re-indexed with the new model; this takes {_about(eta)}. "
                            "Memory keeps working on the current model until it is done."
                            + (f" The text of your memories is sent to {L.label_of(target)}"
                               + (f" at {L.safe_url((target.get('upstream') or {}).get('base_url', ''))}"
                                  if target["option"] == "server" else "") + "."
                               if target["option"] not in ("cpu", "gpu") else "")
                            + (f" The {L.human_size(L.GPU_MODEL['size'])} model is downloaded first."
                               if target["option"] == "gpu" and not L.model_verified() else "")),
                "actions": [{"id": "rebuild", "label": "Re-index and switch", "primary": True}]}}
        mode = "reindex"

    job = {"id": uuid.uuid4().hex[:12], "phase": "queued", "mode": mode, "target": target, "previous": active,
           "created_at": _now(), "progress": {"total": n} if mode == "reindex" else {}, "error": None,
           "message": "Waiting to start", "estimate_s": int(eta) if mode == "reindex" else None}
    CANCEL_FILE.unlink(missing_ok=True)
    save_job(job)
    what = {"switch": "Switching", "keep": "Switching (keeping your memories as they are)",
            "reindex": f"Re-indexing {n:,} memories"}[mode]
    return {"ok": True, "changed": True, "job": public_job(job),
            "message": f"{what} to {L.label_of(target)}. Settings › Agent › Memory shows the progress."}


def cancel() -> Dict[str, Any]:
    job = read_job()
    if not job_active(job):
        return {"ok": True, "cancelled": False, "message": "Nothing is in progress."}
    if job.get("phase") == "swapping":
        raise UserError("The change is in its last step and can no longer be cancelled.")
    CANCEL_FILE.write_text(str(_now()))
    return {"ok": True, "cancelled": True, "message": "Cancelling…"}


# ── services ─────────────────────────────────────────────────────────────

def _pids(pattern: str) -> List[int]:
    me = os.getpid()
    out = []
    for p in Path("/proc").iterdir():
        if not p.name.isdigit() or int(p.name) == me:
            continue
        try:
            cmd = (p / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")
        except OSError:
            continue
        if pattern in cmd and "job-loop" not in cmd:
            out.append(int(p.name))
    return out


def bounce(pattern: str) -> int:
    """Restart a box service by stopping its process: s6 starts it again, and its
    run script reads the choice afresh. Works as the box's own user (no s6 rights needed)."""
    n = 0
    for pid in _pids(pattern):
        try:
            os.kill(pid, signal.SIGTERM)
            n += 1
        except OSError:
            pass
    return n


def _http_ok(url: str, timeout: float = 3) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status == 200
    except Exception:
        return False


def _wait(pred, seconds: float, step: float = 1.0) -> bool:
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(step)
    return pred()


def memory_stop() -> None:
    L.HOLD_FILE.write_text(str(_now()))
    bounce("parley-box/memory/serve.py")
    if not _wait(lambda: not _pids("parley-box/memory/serve.py"), 60):
        raise RuntimeError("the memory server did not stop")


def memory_start(wait_s: float = 240) -> bool:
    L.HOLD_FILE.unlink(missing_ok=True)
    return _wait(lambda: _http_ok(f"http://127.0.0.1:{MEM_PORT}/health"), wait_s, 2)


# ── embedding text the way the memory server did ─────────────────────────

def _readable(dt: datetime) -> str:
    # hindsight_api MemoryEngine._format_readable_date ("June 2024"); self-test compares.
    return f"{dt.strftime('%B')} {dt.strftime('%Y')}"


def unit_input(row: Dict[str, Any], entities: List[str]) -> str:
    """The text retain fed to the embedding model for a memory unit (hindsight's
    retain.embedding_processing.augment_texts_with_dates; observations embed raw).
    Entity names are the resolved ones — best effort, as the reference install's re-embed."""
    text = row["text"] or ""
    if row.get("source_memory_ids") or row.get("fact_type") == "observation":
        return text
    when = row.get("occurred_start") or row.get("mentioned_at")
    if when is not None:
        end = row.get("occurred_end")
        if end and end != row.get("occurred_start"):
            text = f"{text} (happened from {_readable(when)} to {_readable(end)})"
        else:
            text = f"{text} (happened in {_readable(when)})"
    if entities:
        text = f"{text} [{', '.join(entities)}]"
    return text


def model_input(row: Dict[str, Any]) -> str:
    # hindsight_api MemoryEngine.create_mental_model: f"{name} {content}".
    return f"{row['name']} {row['content']}"


class Encoder:
    """Embeds with the job's target exactly as the memory server will: the CPU
    model through the server's own class, everything else through embedlib
    (what the embedding proxy serves)."""

    def __init__(self, spec: dict):
        self.spec = spec
        self.local = None

    async def start(self) -> None:
        if self.spec["option"] == "cpu":
            os.environ.setdefault("HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL", "/opt/hindsight/models/embed")
            from hindsight_api.engine.embeddings import LocalSTEmbeddings
            self.local = LocalSTEmbeddings(model_name=os.environ["HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL"], force_cpu=True)
            await self.local.initialize()

    def encode(self, texts: List[str]) -> List[List[float]]:
        if self.local is not None:
            return [list(map(float, v)) for v in self.local.encode(texts)]
        return L.embed_resilient(self.spec, texts)


# ── the job ──────────────────────────────────────────────────────────────

def _check_cancel() -> None:
    if CANCEL_FILE.exists():
        raise Cancelled()


def _phase(job: dict, phase: str, message: str) -> None:
    job["phase"] = phase
    job["message"] = message
    save_job(job)
    print(f"[memory-job] {job['id']}: {phase} — {message}", flush=True)


def download(job: dict) -> None:
    g = L.GPU_MODEL
    final = L.model_path()
    part = final.with_name(final.name + ".part")
    L.MODELS_DIR.mkdir(parents=True, exist_ok=True)
    total = g["size"]
    have = part.stat().st_size if part.exists() else 0
    if have > total:
        part.unlink()
        have = 0
    free = shutil.disk_usage(L.MODELS_DIR).free
    if free < (total - have) + (512 << 20):
        raise RuntimeError(f"not enough free disk for the model: it needs {L.human_size(total - have)}, "
                           f"{L.human_size(free)} are free")
    h = hashlib.sha256()
    if have:
        with open(part, "rb") as f:
            for block in iter(lambda: f.read(4 << 20), b""):
                h.update(block)
    req = urllib.request.Request(L.model_url(), headers={"User-Agent": "parley-box-memory",
                                                         **({"Range": f"bytes={have}-"} if have else {})})
    job["progress"] = {"bytes": have, "bytes_total": total, "bytes_rate": 0}
    _phase(job, "download", f"Downloading {g['label']} ({L.human_size(total)})")
    with urllib.request.urlopen(req, timeout=60) as r:
        if have and r.status != 206:          # the server ignored the range: start over
            have = 0
            h = hashlib.sha256()
            mode = "wb"
        else:
            mode = "ab" if have else "wb"
        t0, b0, last = time.monotonic(), have, 0.0
        with open(part, mode) as out:
            while True:
                block = r.read(1 << 20)
                if not block:
                    break
                out.write(block)
                h.update(block)
                have += len(block)
                now = time.monotonic()
                if now - last >= 1.0:
                    last = now
                    job["progress"] = {"bytes": have, "bytes_total": total,
                                       "bytes_rate": int((have - b0) / max(now - t0, 0.001))}
                    save_job(job)
                    _check_cancel()
    if have != total:
        raise RuntimeError(f"the download ended early ({have:,} of {total:,} bytes); choose the GPU option again to resume")
    digest = h.hexdigest()
    if digest != g["sha256"]:
        part.unlink(missing_ok=True)
        raise RuntimeError(f"the downloaded model failed its checksum (got {digest[:16]}…, expected {g['sha256'][:16]}…); it was deleted")
    os.replace(part, final)
    L.write_json(final.with_name(final.name + ".verified"), {"sha256": digest, "size": total, "at": _now(),
                                                              "url": L.model_url()}, 0o644)
    job["progress"] = {"bytes": total, "bytes_total": total}


def start_target(job: dict) -> None:
    spec = job["target"]
    if spec["option"] == "gpu":
        _phase(job, "starting", "Starting the GPU embedding server")
        bounce("embeddings.py gpu-serve")
        bounce(str(L.LLAMA_SERVER))
        up = spec["upstream"]["base_url"].rsplit("/v1", 1)[0]
        if not _wait(lambda: _http_ok(up + "/health"), 600, 2):
            raise RuntimeError("the GPU embedding server did not start (docker logs: [memory-gpu])")
    else:
        _phase(job, "starting", f"Checking {L.label_of(spec)}")
    if spec["option"] == "cpu":
        return
    try:
        v = L.embed(spec, ["dimension probe"], timeout=60)
    except L.EmbedError as e:
        raise RuntimeError(f"{L.label_of(spec)} did not embed a test sentence: {e}")
    if len(v[0]) != int(spec["dims"]):
        raise RuntimeError(f"{L.label_of(spec)} answered {len(v[0])} dimensions, {spec['dims']} expected")


async def _ensure_stage(conn, job: dict) -> None:
    dims = int(job["target"]["dims"])
    tag = f"{job['id']}|{job['target']['key']}"
    if await _exists(conn, STAGE):
        have = await conn.fetchval("SELECT obj_description($1::regclass, 'pg_class')", f"public.{STAGE}")
        if have == tag:
            return
        await conn.execute(f"DROP TABLE public.{STAGE}")
    await conn.execute(f"CREATE TABLE public.{STAGE} (tbl text NOT NULL, id text NOT NULL, text_md5 text NOT NULL, "
                       f"embedding vector({dims}) NOT NULL, PRIMARY KEY (tbl, id))")
    await conn.execute(f"COMMENT ON TABLE public.{STAGE} IS {_lit(tag)}")


def _lit(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


async def _entities(conn, ids: List[Any]) -> Dict[Any, List[str]]:
    if not ids:
        return {}
    rows = await conn.fetch(
        "SELECT ue.unit_id, e.canonical_name FROM public.unit_entities ue JOIN public.entities e ON e.id = ue.entity_id "
        "WHERE ue.unit_id = ANY($1::uuid[]) ORDER BY ue.unit_id, e.canonical_name", ids)
    out: Dict[Any, List[str]] = {}
    for r in rows:
        out.setdefault(r["unit_id"], []).append(r["canonical_name"])
    return out


async def _stage_pass(conn, job: dict, enc: Encoder, catch_up: bool) -> int:
    """Embed every row not yet in the stage table (and, when catching up, every
    row whose text changed since it was staged). Resumable: the stage table is
    the progress."""
    done = 0
    t0 = time.monotonic()
    base = int(await conn.fetchval(f"SELECT count(*) FROM public.{STAGE}"))
    has_entities = await _exists(conn, "unit_entities") and await _exists(conn, "entities")
    for table in await vector_tables(conn):
        if table not in KNOWN_TABLES:
            continue
        id_type = await conn.fetchval(
            "SELECT format_type(a.atttypid, a.atttypmod) FROM pg_attribute a WHERE a.attrelid = $1::regclass "
            "AND a.attname = 'id'", f'public."{table}"')
        changed = (f" OR s.text_md5 <> md5(coalesce(t.text, ''))" if table == "memory_units"
                   else " OR s.text_md5 <> md5(coalesce(t.name, '') || ' ' || coalesce(t.content, ''))") if catch_up else ""
        cols = ("t.id, t.id::text AS sid, t.text, t.fact_type, t.occurred_start, t.occurred_end, t.mentioned_at, "
                "t.source_memory_ids" if table == "memory_units"
                else "t.id, t.id::text AS sid, coalesce(t.name, '') AS name, coalesce(t.content, '') AS content")
        last = None
        while True:
            _check_cancel()
            rows = await conn.fetch(
                f"SELECT {cols} FROM public.\"{table}\" t LEFT JOIN public.{STAGE} s ON s.tbl = $1 AND s.id = t.id::text "
                f"WHERE ($2::text IS NULL OR t.id > CAST($2::text AS {id_type})) AND (s.id IS NULL{changed}) "
                f"ORDER BY t.id LIMIT $3", table, last, BATCH)
            if not rows:
                break
            last = rows[-1]["sid"]
            if table == "memory_units":
                ents = await _entities(conn, [r["id"] for r in rows]) if has_entities else {}
                texts = [unit_input(dict(r), ents.get(r["id"], [])) for r in rows]
                md5s = [hashlib.md5((r["text"] or "").encode()).hexdigest() for r in rows]
            else:
                texts = [model_input(dict(r)) for r in rows]
                md5s = [hashlib.md5(t.encode()).hexdigest() for t in texts]
            vecs = await asyncio.get_running_loop().run_in_executor(None, enc.encode, texts)
            if len(vecs) != len(rows):
                raise RuntimeError(f"{len(vecs)} vectors for {len(rows)} memories")
            await conn.executemany(
                f"INSERT INTO public.{STAGE} (tbl, id, text_md5, embedding) VALUES ($1, $2, $3, $4::vector) "
                f"ON CONFLICT (tbl, id) DO UPDATE SET text_md5 = EXCLUDED.text_md5, embedding = EXCLUDED.embedding",
                [(table, r["sid"], m, "[" + ",".join(repr(float(x)) for x in v) + "]") for r, m, v in zip(rows, md5s, vecs)])
            done += len(rows)
            if not catch_up:
                el = time.monotonic() - t0
                p = job.setdefault("progress", {})
                p["done"] = base + done
                p["rate"] = round(done / el, 2) if el > 0 else 0
                save_job(job)
    return done


async def _swap(conn, job: dict, enc: Optional[Encoder]) -> Dict[str, Any]:
    target = job["target"]
    dims = int(target["dims"])
    mode = job["mode"]
    tables = [t for t in await vector_tables(conn)]
    unknown = [t for t in tables if t not in KNOWN_TABLES
               and await conn.fetchval(f'SELECT count(*) FROM public."{t}" WHERE embedding IS NOT NULL')]
    if unknown and mode == "reindex":
        raise RuntimeError(f"tables this box does not know how to re-index hold vectors: {', '.join(unknown)}")
    caught = 0
    if mode == "reindex":
        caught = await _stage_pass(conn, job, enc, catch_up=True)
    async with conn.transaction():
        await conn.execute("LOCK TABLE " + ", ".join(f'public."{t}"' for t in tables) + " IN ACCESS EXCLUSIVE MODE")
        before = {t: int(await conn.fetchval(f'SELECT count(*) FROM public."{t}" WHERE embedding IS NOT NULL'))
                  for t in tables}
        if mode == "switch" and any(before.values()):
            # Vectors appeared after the choice (finding 4): a switch would erase them.
            raise RuntimeError("memories were saved while the change was starting; it will re-index them")
        idx = await conn.fetch(
            "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ANY($1::text[]) "
            "AND indexdef ILIKE '%embedding%' AND (indexdef ILIKE '%hnsw%' OR indexdef ILIKE '%ivfflat%')", tables)
        if mode != "keep":
            for r in idx:
                await conn.execute(f'DROP INDEX public."{r["indexname"]}"')
            for t in tables:
                await conn.execute(f'ALTER TABLE public."{t}" ALTER COLUMN embedding TYPE vector({dims}) USING NULL')
            if mode == "reindex":
                for t in tables:
                    if t in KNOWN_TABLES:
                        await conn.execute(f'UPDATE public."{t}" t SET embedding = s.embedding FROM public.{STAGE} s '
                                           f"WHERE s.tbl = $1 AND s.id = t.id::text", t)
            if mode == "reindex":
                # Every vector the bank had must be there again before this commits.
                for t in tables:
                    after = int(await conn.fetchval(f'SELECT count(*) FROM public."{t}" WHERE embedding IS NOT NULL'))
                    if after < before[t]:
                        raise RuntimeError(f"{before[t] - after} memories in {t} would lose their vector; nothing was changed")
            await conn.execute("SET LOCAL maintenance_work_mem = '512MB'")
            for r in idx:
                await conn.execute(r["indexdef"])
        await conn.execute(f"CREATE TABLE IF NOT EXISTS public.{MARKER} (id int PRIMARY KEY, spec_key text NOT NULL, "
                           "dims int NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())")
        await conn.execute(f"INSERT INTO public.{MARKER} (id, spec_key, dims) VALUES (1, $1, $2) ON CONFLICT (id) DO "
                           "UPDATE SET spec_key = EXCLUDED.spec_key, dims = EXCLUDED.dims, updated_at = now()",
                           target["key"], dims)
    missing = 0
    if mode == "reindex":
        try:
            for t in tables:
                if t in KNOWN_TABLES:
                    missing += int(await conn.fetchval(f'SELECT count(*) FROM public."{t}" WHERE embedding IS NULL'))
        except Exception:
            pass
    return {"caught_up": caught, "indexes": len(idx), "without_vector": missing}


async def _prepare_reindex(conn, job: dict) -> "Encoder":
    enc = Encoder(job["target"])
    await enc.start()
    await _ensure_stage(conn, job)
    return enc


async def _run_db(job: dict) -> Dict[str, Any]:
    """Stage (re-index), then — holding SWAP_LOCK so no backup dumps the bank
    half-way (finding 5) — stop memory, swap, and make the choice file follow."""
    enc = None
    conn = await db_connect()
    try:
        if job["mode"] == "reindex":
            enc = await _prepare_reindex(conn, job)
            if job["phase"] != "swapping":
                p = job.setdefault("progress", {})
                p["total"] = int((await db_info(conn))["memories"])
                p["done"] = int(await conn.fetchval(f"SELECT count(*) FROM public.{STAGE}"))
                _phase(job, "staging", f"Re-indexing {p['total']:,} memories with {L.label_of(job['target'])}")
                await _stage_pass(conn, job, enc, catch_up=False)
        with file_lock(SWAP_LOCK, wait_s=6 * 3600):
            _phase(job, "swapping", "Switching memory over (it pauses for a moment)")
            memory_stop()
            if job["mode"] == "switch" and int((await db_info(conn))["memories"]):
                # The bank was empty when the change was chosen, and memories were
                # saved since (e.g. while the GPU model downloaded): re-index them
                # instead of erasing them (finding 4). Memory is stopped, so the set is final.
                job["mode"] = "reindex"
                job.setdefault("progress", {})["total"] = int((await db_info(conn))["memories"])
                _phase(job, "swapping", "Re-indexing the memories saved while the change started")
                enc = await _prepare_reindex(conn, job)
            result = await _swap(conn, job, enc)
            finish_switch(job)
        if job["mode"] == "reindex":
            try:
                await conn.execute(f"DROP TABLE IF EXISTS public.{STAGE}")
            except Exception:
                pass                          # dropped at the next change
        return result
    finally:
        await conn.close()


def finish_switch(job: dict) -> None:
    """After the commit: the choice file follows the database, then the services."""
    L.set_active(job["target"])
    bounce("embed_proxy.py")
    if job["previous"].get("option") == "gpu" and job["target"].get("option") != "gpu":
        bounce(str(L.LLAMA_SERVER))          # parks: the GPU is no longer wanted


def park_gpu() -> None:
    """A change that started the GPU server and then stopped: stop it again unless memory uses it."""
    if not L.gpu_wanted():
        bounce(str(L.LLAMA_SERVER))


DB_WAIT_S = 600


def _db_info_waiting(seconds: float) -> Optional[Dict[str, Any]]:
    """db_info, retried while the database starts or recovers (it may be replaying
    its log after a crash for a while); None if it never answered."""
    end = time.monotonic() + seconds
    while True:
        info, _ = db_info_sync()
        if info is not None or time.monotonic() >= end:
            return info
        time.sleep(3)


def run_job(job: dict) -> None:
    try:
        _check_cancel()
        if job["phase"] == "swapping":
            # A restart interrupted the swap. The marker says whether it committed —
            # and only a database that ANSWERS can say it did not (finding 6): until
            # then the job stays `swapping` and the memory server stays held.
            L.HOLD_FILE.write_text(str(_now()))
            info = _db_info_waiting(DB_WAIT_S)
            if info is None:
                print(f"[memory-job] {job['id']}: the database is not answering; the swap's outcome is unknown, "
                      "memory stays paused until it answers", flush=True)
                return
            if info.get("marker") == job["target"]["key"]:
                with file_lock(SWAP_LOCK, wait_s=600):
                    finish_switch(job)
                ok = memory_start()
                job.update(phase="done", finished_at=_now(), message="Done" if ok else "Done; the memory server is still starting")
                save_job(job)
                return
        if job["target"]["option"] == "gpu" and not L.model_verified():
            download(job)
        _check_cancel()
        start_target(job)
        _check_cancel()
        result = asyncio.run(_run_db(job))
        ok = memory_start()
        job["result"] = result
        note = "" if ok else " The memory server is still starting."
        if result.get("without_vector"):
            note += f" {result['without_vector']} memories have no vector (empty text)."
        job.update(phase="done", finished_at=_now(), error=None,
                   message=f"Memory now uses {L.label_of(job['target'])}.{note}")
        save_job(job)
        print(f"[memory-job] {job['id']}: done {result}", flush=True)
    except Superseded as e:
        print(f"[memory-job] {job['id']}: stopped: {e}", flush=True)
    except Cancelled:
        _cleanup_stage()
        job.update(phase="cancelled", finished_at=_now(), message="Cancelled; memory keeps its current model")
        save_job(job)
        CANCEL_FILE.unlink(missing_ok=True)
        park_gpu()
        print(f"[memory-job] {job['id']}: cancelled", flush=True)
    except Exception as e:
        info = _db_info_waiting(DB_WAIT_S if job.get("phase") == "swapping" else 0)
        if job.get("phase") == "swapping" and info is None:
            # Committed or not is unknown: keep the job and the hold; the loop asks again.
            L.HOLD_FILE.write_text(str(_now()))
            print(f"[memory-job] {job['id']}: error during the swap ({L.redact(e)[:200]}); the database is not "
                  "answering, so memory stays paused until it can say whether the swap committed", flush=True)
            return
        if info and info.get("marker") == job["target"]["key"] and job.get("phase") == "swapping":
            # The vectors committed; only something after failed. Finish rather than strand memory.
            with file_lock(SWAP_LOCK, wait_s=600):
                finish_switch(job)
            ok = memory_start()
            job.update(phase="done", finished_at=_now(), error=None,
                       message=f"Memory now uses {L.label_of(job['target'])}." + ("" if ok else " The memory server is still starting."))
            save_job(job)
            print(f"[memory-job] {job['id']}: done after a late error: {e}", flush=True)
            return
        err = L.redact(e, L.upstream_key(job.get("target") or {}))
        job.update(phase="failed", finished_at=_now(), error=err[:400],
                   message="The change did not finish; memory keeps its current model")
        try:
            save_job(job)
        except Superseded:
            pass
        park_gpu()
        L.HOLD_FILE.unlink(missing_ok=True)
        print(f"[memory-job] {job['id']}: FAILED: {e.__class__.__name__}: {err}", flush=True)


def _cleanup_stage() -> None:
    async def go():
        conn = await db_connect()
        try:
            await conn.execute(f"DROP TABLE IF EXISTS public.{STAGE}")
        finally:
            await conn.close()
    try:
        asyncio.run(go())
    except Exception:
        pass


def job_loop() -> None:
    if Path("/opt/hindsight").is_dir():
        os.chdir("/opt/hindsight")         # the server's config loads the first .env up from here
    if not job_active(read_job()):
        L.HOLD_FILE.unlink(missing_ok=True)
    marked_at = 0.0
    while True:
        job = read_job()
        if job_active(job):
            run_job(job)
        elif time.monotonic() - marked_at > 60:
            marked_at = time.monotonic()
            if mark_native():
                marked_at = float("inf")      # marked (or already was): nothing more to do
        time.sleep(2)


def mark_native() -> bool:
    """Record the active model in the marker table while the bank is still EMPTY: the
    vectors this box's memory server then writes are known to be that model's, so a
    bank is only of unknown origin when it was brought in (finding 11). True once the
    bank carries a marker."""
    async def go() -> bool:
        conn = await db_connect()
        try:
            if not await _exists(conn, "memory_units"):
                return False                  # the server has not created its tables yet
            if await _exists(conn, MARKER) and await conn.fetchval(f"SELECT spec_key FROM public.{MARKER} WHERE id = 1"):
                return True
            active = L.active_spec()
            async with conn.transaction():
                tables = await vector_tables(conn)
                if tables:
                    await conn.execute("LOCK TABLE " + ", ".join(f'public."{t}"' for t in tables) + " IN SHARE MODE")
                for t in tables:
                    if await conn.fetchval(f'SELECT EXISTS (SELECT 1 FROM public."{t}" WHERE embedding IS NOT NULL)'):
                        return True           # vectors of unknown origin: the person keeps or re-indexes them
                await conn.execute(f"CREATE TABLE IF NOT EXISTS public.{MARKER} (id int PRIMARY KEY, spec_key text NOT NULL, "
                                   "dims int NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())")
                await conn.execute(f"INSERT INTO public.{MARKER} (id, spec_key, dims) VALUES (1, $1, $2) "
                                   "ON CONFLICT (id) DO NOTHING", active["key"], int(active["dims"]))
            return True
        finally:
            await conn.close()
    if not memory_enabled() or managed_by_env():
        return True
    try:
        with file_lock(SWAP_LOCK, wait_s=0):
            return asyncio.run(go())
    except Exception:
        return False


# ── the memory server's environment ──────────────────────────────────────

def reconcile() -> dict:
    """The spec the memory server must start with. Normally the choice file; if a
    swap committed but the box stopped before the choice file followed, the
    database's marker says so and the choice file is brought up to date."""
    active = L.active_spec()
    job = read_job() or {}
    candidates = [s for s in (job.get("target"), job.get("previous")) if isinstance(s, dict) and s.get("key")]
    if any(s["key"] != active["key"] for s in candidates):
        info, _ = db_info_sync()
        marker = (info or {}).get("marker")
        if marker and marker != active["key"]:
            # The bank's vectors are another model's than the choice file says: a swap
            # that committed before its choice file followed, or a restore that paired a
            # bank with a newer choice (finding 5). Follow the vectors when the job
            # knows their model.
            for s in candidates:
                if s["key"] == marker:
                    L.set_active(s)
                    print(f"[memory] the bank's vectors are {L.label_of(s)}'s; the choice follows them", file=sys.stderr)
                    return s
    return active


def env_lines(spec: dict) -> List[str]:
    if spec.get("option") == "cpu":
        return ["export HINDSIGHT_API_EMBEDDINGS_PROVIDER=local"]
    token = os.environ.get("PARLEY_PLATFORM_TOKEN") or L.env_file_values(L.HOME / ".env").get("PARLEY_PLATFORM_TOKEN", "")
    vals = {
        "HINDSIGHT_API_EMBEDDINGS_PROVIDER": "openai",
        "HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL": f"http://127.0.0.1:{L.EMBED_PORT}/v1",
        "HINDSIGHT_API_EMBEDDINGS_OPENAI_MODEL": spec["model"],
        # The proxy's own gate, not a provider key (the proxy holds that).
        "HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY": token or "local",
        "HINDSIGHT_API_EMBEDDINGS_OPENAI_BATCH_SIZE": os.environ.get("HINDSIGHT_API_EMBEDDINGS_OPENAI_BATCH_SIZE") or "64",
    }
    return [f"export {k}={shlex.quote(str(v))}" for k, v in vals.items()]


# ── llama.cpp for the GPU option ─────────────────────────────────────────

def gpu_serve() -> None:
    if not L.gpu_wanted() or not L.model_verified():
        while True:                      # parked; a change bounces this process
            time.sleep(3600)
    g = L.GPU_MODEL
    gpu = L.detect_gpu(max_age_s=0)
    args = [str(L.LLAMA_SERVER), "-m", str(L.model_path()), "--embeddings",
            "--host", "127.0.0.1", "--port", L.GPU_PORT, "--alias", g["alias"],
            "-ngl", "0" if gpu.get("fake") else "999",
            "-c", "4096", "-ub", "2048", "-b", "2048", "--parallel", "2", "--no-webui"]
    if g["pooling"]:
        args += ["--pooling", g["pooling"]]
    args += shlex.split(os.environ.get("PARLEY_MEMORY_GPU_ARGS") or "")
    print("[memory-gpu] " + " ".join(args), flush=True)
    os.execv(args[0], args)


# ── build-time self-test ─────────────────────────────────────────────────

def self_test() -> int:
    """The re-index must embed the same text the memory server did: compare the
    reconstruction with the installed server's own functions."""
    from hindsight_api.engine.retain.embedding_processing import augment_texts_with_dates
    from hindsight_api.engine.retain.types import ExtractedFact
    import inspect
    from hindsight_api.engine import memory_engine

    src = inspect.getsource(memory_engine.MemoryEngine._format_readable_date)
    assert 'strftime("%B")' in src and 'strftime("%Y")' in src, "the server's date format changed"
    assert 'embedding_text = f"{name} {content}"' in inspect.getsource(memory_engine), \
        "the server's mental-model embedding text changed"
    d1, d2 = datetime(2024, 6, 3), datetime(2024, 9, 1)
    cases = [
        ({"text": "A", "fact_type": "world", "occurred_start": d1, "occurred_end": None, "mentioned_at": None}, ["X", "Y"]),
        ({"text": "B", "fact_type": "experience", "occurred_start": d1, "occurred_end": d2, "mentioned_at": None}, []),
        ({"text": "C", "fact_type": "world", "occurred_start": None, "occurred_end": None, "mentioned_at": d2}, ["Z"]),
        ({"text": "D", "fact_type": "world", "occurred_start": None, "occurred_end": None, "mentioned_at": None}, []),
        ({"text": "E", "fact_type": "experience", "occurred_start": d1, "occurred_end": d1, "mentioned_at": d2}, ["Q"]),
    ]
    for row, ents in cases:
        fact = ExtractedFact(fact_text=row["text"], fact_type=row["fact_type"], entities=ents,
                             occurred_start=row["occurred_start"], occurred_end=row["occurred_end"],
                             mentioned_at=row["mentioned_at"])
        want = augment_texts_with_dates([fact], _readable)[0]
        got = unit_input({**row, "source_memory_ids": None}, ents)
        assert got == want, f"{got!r} != {want!r}"
    obs = unit_input({"text": "raw", "fact_type": "observation", "occurred_start": d1, "source_memory_ids": None}, ["X"])
    assert obs == "raw"
    v = L.normalise([3.0, 4.0, 12.0], 2, True)
    assert abs(v[0] - 0.6) < 1e-9 and abs(v[1] - 0.8) < 1e-9
    print("ok: re-index inputs match the memory server's retain pipeline")
    return 0


# ── CLI ──────────────────────────────────────────────────────────────────

def _emit(obj: Any) -> None:
    print(json.dumps(obj, default=str), flush=True)


def main(argv: List[str]) -> int:
    cmd = argv[0] if argv else "status"
    try:
        if cmd == "status":
            _emit(status())
        elif cmd == "choose":
            raw = sys.stdin.read()
            try:
                req = json.loads(raw or "{}")
            except ValueError:
                raise UserError("the request is not valid JSON")
            if not isinstance(req, dict):
                raise UserError("the request is not an object")
            _emit(choose(req))
        elif cmd == "cancel":
            _emit(cancel())
        elif cmd == "env":
            print("\n".join(env_lines(reconcile())))
        elif cmd == "job-loop":
            job_loop()
        elif cmd == "gpu-serve":
            gpu_serve()
        elif cmd == "self-test":
            return self_test()
        else:
            print(__doc__, file=sys.stderr)
            return 2
    except UserError as e:
        _emit({"ok": False, "error": str(e)})
        return EX_USER
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
