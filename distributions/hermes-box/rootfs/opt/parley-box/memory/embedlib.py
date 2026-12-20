"""Where long-term memory embeds text — shared by the box's embedding tool
(embeddings.py), its embedding proxy (embed_proxy.py) and the health check.

Memory turns every saved fact and every recall query into a vector. Which
model does that is a choice made at install (setup wizard › Memory) and
changeable later (Settings › Agent › Memory). The choices ("options"):

  cpu         BAAI/bge-small-en-v1.5 inside the memory server, on the CPU (384-d).
              Baked into the image; the default.
  gpu         Qwen3-Embedding-4B (Q6_K GGUF) on llama.cpp in the box, on an NVIDIA
              GPU through Vulkan, shortened to 2000 dimensions (Matryoshka) and
              re-normalised — what the reference install does. The model is
              downloaded on first selection (3.3 GB, checksum pinned).
  server      any OpenAI-compatible /embeddings endpoint the owner already runs.
  openai      OpenAI's embedding API (a key).
  openrouter  OpenRouter's embedding API (a key).

Everything but `cpu` reaches the memory server through the box's embedding
proxy (embed_proxy.py, 127.0.0.1:PARLEY_MEMORY_EMBED_PORT): one place that
holds the key, asks for `dimensions` where the provider supports it, shortens
and re-normalises where the model allows it, and counts failures for health.

A "spec" is the stored description of one choice. Its `key` names the vector
space it produces: two specs with the same key make interchangeable vectors,
so switching between them needs no re-indexing. A provider key is never part
of the key, and never leaves this file's callers in a status document.

Stdlib only: the proxy and the health check import it from interpreters that
do not have the memory server's packages.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

HOME = Path(os.environ.get("HERMES_HOME") or "/opt/data")
MEM_DIR = Path(os.environ.get("PARLEY_MEMORY_DIR") or HOME / "memory")
CHOICE_FILE = MEM_DIR / "embedding.json"
JOB_FILE = MEM_DIR / "embedding-job.json"
MODELS_DIR = MEM_DIR / "models"
HOLD_FILE = MEM_DIR / "hold"          # memory/run waits while this exists (the swap)
GPU_CACHE = MEM_DIR / ".gpu-detect.json"

EMBED_PORT = os.environ.get("PARLEY_MEMORY_EMBED_PORT") or "8767"
GPU_PORT = os.environ.get("PARLEY_MEMORY_GPU_PORT") or "8768"
LLAMA_SERVER = Path(os.environ.get("PARLEY_LLAMA_SERVER") or "/opt/llama.cpp/llama-server")

# pgvector's HNSW index holds at most 2000 dimensions (the memory server refuses more).
MAX_DIMS = 2000

CPU_MODEL = "BAAI/bge-small-en-v1.5"
CPU_DIMS = 384

# The GPU option's model, pinned (Hugging Face revision + the file's sha256 from
# the repository's LFS record, checked after download). Overridable for tests
# with a tiny GGUF; the README says which.
GPU_MODEL = {
    "repo": os.environ.get("PARLEY_MEMORY_GPU_REPO") or "Qwen/Qwen3-Embedding-4B-GGUF",
    "revision": os.environ.get("PARLEY_MEMORY_GPU_REVISION") or "f4602530db1d980e16da9d7d3a70294cf5c190be",
    "file": os.environ.get("PARLEY_MEMORY_GPU_FILE") or "Qwen3-Embedding-4B-Q6_K.gguf",
    "sha256": os.environ.get("PARLEY_MEMORY_GPU_SHA256") or "7e7693eb2503fff2050a0bd45ce7e4f08c617a3bbe0b5ee25896113d97a9fe51",
    "size": int(os.environ.get("PARLEY_MEMORY_GPU_SIZE") or 3305684256),
    "alias": os.environ.get("PARLEY_MEMORY_GPU_ALIAS") or "qwen3-embedding-4b",
    "label": os.environ.get("PARLEY_MEMORY_GPU_LABEL") or "Qwen3-Embedding-4B",
    "dims": int(os.environ.get("PARLEY_MEMORY_GPU_DIMS") or 2000),
    # Qwen3-Embedding's card: last-token pooling. Empty = the GGUF's own setting.
    "pooling": os.environ.get("PARLEY_MEMORY_GPU_POOLING", "last"),
}

# Cloud models offered, with the dimensions the database stores. `send` = ask the
# provider for that many (OpenAI-style `dimensions`); `truncate` = the model is
# Matryoshka-trained, so a longer answer may be shortened here.
CLOUD = {
    "openai": {
        "label": "OpenAI", "base_url": "https://api.openai.com/v1", "key_env": ["OPENAI_API_KEY", "PARLEY_OPENAI_SPEECH_KEY"],
        "help_url": "https://platform.openai.com/api-keys",
        "models": [
            {"id": "text-embedding-3-small", "dims": 1536, "send": False, "truncate": False},
            {"id": "text-embedding-3-large", "dims": 2000, "send": True, "truncate": True},
        ],
    },
    "openrouter": {
        "label": "OpenRouter", "base_url": "https://openrouter.ai/api/v1", "key_env": ["OPENROUTER_API_KEY"],
        "help_url": "https://openrouter.ai/keys",
        "models": [
            # The reference install's cloud fallback: the same vectors as the GPU option.
            {"id": "qwen/qwen3-embedding-4b", "dims": 2000, "send": True, "truncate": True},
            {"id": "openai/text-embedding-3-small", "dims": 1536, "send": False, "truncate": False},
        ],
    },
}

# Rough texts per second, for "this takes about X" before a re-index starts
# (the reference install: 88/s for Qwen3-Embedding-4B on its GPU; bge-small on
# 4 CPU threads ~130/s in batches). A remote endpoint is timed by its probe.
NOMINAL_RATE = {"cpu": 100.0, "gpu": 60.0}


# ── small file helpers ───────────────────────────────────────────────────

def human_size(n: float) -> str:
    return f"{n / 1e9:.1f} GB" if n >= 1e9 else f"{max(1, round(n / 1e6))} MB"


def read_json(path: Path) -> Optional[dict]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def write_json(path: Path, data: dict, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, sort_keys=True)
        f.write("\n")
    os.replace(tmp, path)


def env_file_values(*paths: Path) -> Dict[str, str]:
    """KEY=value lines of the box's env files (Hermes' .env, then Parley's), last wins."""
    out: Dict[str, str] = {}
    for p in paths:
        try:
            for line in p.read_text(encoding="utf-8", errors="replace").splitlines():
                m = re.match(r"^([A-Z][A-Z0-9_]*)=(.*)$", line)
                if m and m.group(2).strip():
                    out[m.group(1)] = m.group(2).strip().strip('"').strip("'")
        except OSError:
            pass
    return out


def saved_keys() -> Dict[str, str]:
    parley_env = Path(os.environ.get("PARLEY_ENV_FILE") or HOME / "parley" / "parley.env")
    vals = env_file_values(HOME / ".env", parley_env)
    for k in ("OPENAI_API_KEY", "OPENROUTER_API_KEY", "PARLEY_OPENAI_SPEECH_KEY"):
        if os.environ.get(k):
            vals.setdefault(k, os.environ[k])
    return vals


def saved_key_for(provider: str) -> Tuple[str, str]:
    """(env name, key) of a key already saved in the box for a cloud provider; ('', '') if none."""
    keys = saved_keys()
    for name in CLOUD[provider]["key_env"]:
        if keys.get(name):
            return name, keys[name]
    return "", ""


# ── specs ────────────────────────────────────────────────────────────────

def cpu_spec() -> dict:
    return {"option": "cpu", "model": CPU_MODEL, "dims": CPU_DIMS, "key": f"cpu|{CPU_MODEL}|{CPU_DIMS}"}


def gpu_spec() -> dict:
    g = GPU_MODEL
    return {"option": "gpu", "model": g["alias"], "model_label": g["label"], "dims": g["dims"],
            "key": f"gpu|{g['sha256'][:16]}|{g['dims']}",
            "upstream": {"base_url": f"http://127.0.0.1:{GPU_PORT}/v1", "send": False, "truncate": True}}


def server_spec(base_url: str, model: str, dims: int, send: bool, api_key: str = "") -> dict:
    up = {"base_url": base_url.rstrip("/"), "send": send, "truncate": False}
    if api_key:
        up["api_key"] = api_key
    return {"option": "server", "model": model, "dims": dims, "key": f"server|{up['base_url']}|{model}|{dims}", "upstream": up}


def cloud_spec(provider: str, model_id: str, api_key: str = "", key_env: str = "") -> dict:
    c = CLOUD[provider]
    m = next(x for x in c["models"] if x["id"] == model_id)
    up: Dict[str, Any] = {"base_url": c["base_url"], "send": m["send"], "truncate": m["truncate"]}
    if key_env:
        up["key_env"] = key_env          # read from the box's env files when used
    elif api_key:
        up["api_key"] = api_key
    return {"option": provider, "model": model_id, "dims": m["dims"], "key": f"cloud|{provider}|{model_id}|{m['dims']}",
            "upstream": up}


def label_of(spec: dict) -> str:
    o = spec.get("option")
    if o == "cpu":
        return "On this computer (CPU)"
    if o == "gpu":
        return "On this computer (GPU)"
    if o == "server":
        return "Your embedding server"
    if o in CLOUD:
        return CLOUD[o]["label"]
    return str(o or "?")


def public_spec(spec: Optional[dict]) -> Optional[dict]:
    """What a status document may say about a spec: never a key or a key's env name."""
    if not spec:
        return None
    out = {"option": spec.get("option"), "label": label_of(spec), "model": spec.get("model_label") or spec.get("model"),
           "dims": spec.get("dims")}
    up = spec.get("upstream") or {}
    if spec.get("option") == "server":
        out["base_url"] = up.get("base_url")
    return out


def active_spec() -> dict:
    data = read_json(CHOICE_FILE) or {}
    spec = data.get("active")
    return spec if isinstance(spec, dict) and spec.get("key") else cpu_spec()


def set_active(spec: dict) -> None:
    write_json(CHOICE_FILE, {"active": spec, "updated_at": int(time.time())})


def upstream_key(spec: dict) -> str:
    up = spec.get("upstream") or {}
    if up.get("api_key"):
        return str(up["api_key"])
    if up.get("key_env"):
        return saved_keys().get(str(up["key_env"]), "")
    return ""


# ── talking to an embedding endpoint ─────────────────────────────────────

class EmbedError(Exception):
    """`status`: the endpoint's HTTP status (None = it could not be reached)."""

    def __init__(self, message: str, status: Optional[int] = None):
        super().__init__(message)
        self.status = status


def _post(url: str, body: dict, key: str, timeout: float) -> Tuple[int, Any]:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "User-Agent": "parley-box-memory"})
    if key:
        req.add_header("Authorization", "Bearer " + key)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw or b"null")
        except ValueError:
            return e.code, raw.decode(errors="replace")[:300]


# Anything in a provider's error text that looks like a credential (review finding 7:
# providers echo a rejected key, "Incorrect API key provided: sk-…").
_SECRETISH = re.compile(
    r"(?i)(?P<bearer>bearer\s+)\S+"                                   # Authorization values
    r"|\b(?:sk|pk|rk|or|gsk|xai|key|api|tok|token)[-_][A-Za-z0-9._\-*]{6,}"  # sk-…, sk-or-v1-…, key-…
    r"|\b(?:AKIA|ASIA)[A-Z0-9]{12,}"                             # AWS access key ids
    r"|\b[A-Za-z0-9_\-]{32,}\b"                               # long opaque tokens
    r"|(?P<assign>(?:api[_-]?key|apikey|key|token|secret|password|authorization)[\"']?\s*[:=]\s*[\"']?)[^\s\"',;&]+")


def redact(text: Any, *secrets: str) -> str:
    """Provider text made safe to show, log or persist: the request's own key (and any
    fragment of it a provider might echo) and anything credential-shaped removed."""
    out = str(text or "")
    for sec in secrets:
        if sec and len(sec) >= 4:
            out = out.replace(sec, "***")
            for n in (12, 8):                 # "sk-abc...wxyz"-style partial echoes
                if len(sec) > n * 2:
                    out = out.replace(sec[:n], "***").replace(sec[-n:], "***")

    def sub(m: "re.Match[str]") -> str:
        if m.group("bearer"):
            return m.group("bearer") + "***"
        if m.group("assign"):
            return m.group("assign") + "***"
        return "***"
    return _SECRETISH.sub(sub, out)


def safe_url(url: str) -> str:
    """A URL as it may appear in a message: no user:password@, no query string."""
    p = urllib.parse.urlsplit(str(url or ""))
    host = p.hostname or ""
    if p.port:
        host = f"{host}:{p.port}"
    return urllib.parse.urlunsplit((p.scheme, host, p.path, "", ""))


def _error_text(body: Any, key: str = "") -> str:
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict):
            text = str(err.get("message") or err)
        elif err:
            text = str(err)
        else:
            text = str(body.get("detail") or body.get("message") or body)
    else:
        text = str(body)
    return redact(text, key)[:300]


def normalise(vec: List[float], dims: int, truncate: bool) -> List[float]:
    """Shorten to `dims` when allowed (Matryoshka), then L2-normalise, so cosine
    distance is the same whichever backend answered."""
    if len(vec) > dims:
        if not truncate:
            raise EmbedError(f"the model answered {len(vec)} dimensions, {dims} expected")
        vec = vec[:dims]
    elif len(vec) < dims:
        raise EmbedError(f"the model answered {len(vec)} dimensions, {dims} expected")
    n = math.sqrt(sum(x * x for x in vec)) or 1.0
    return [x / n for x in vec]


def embed_raw(base_url: str, model: str, texts: List[str], key: str = "", dims: Optional[int] = None,
              timeout: float = 120) -> List[List[float]]:
    """POST /embeddings; vectors in input order, exactly as the endpoint returned them."""
    body: Dict[str, Any] = {"model": model, "input": texts}
    if dims:
        body["dimensions"] = dims
    try:
        code, out = _post(base_url.rstrip("/") + "/embeddings", body, key, timeout)
    except (urllib.error.URLError, OSError, ValueError) as e:
        reason = redact(getattr(e, "reason", e), key)[:200]
        raise EmbedError(f"could not reach {safe_url(base_url)} ({reason})") from None
    if code in (401, 403):
        # No provider text: an auth failure's diagnostic is where a key gets echoed.
        raise EmbedError(f"the key was refused ({code}) — check the API key and that it may use this model", code)
    if code != 200 or not isinstance(out, dict) or not isinstance(out.get("data"), list):
        raise EmbedError(f"{safe_url(base_url)} answered {code}: {_error_text(out, key)}", code)
    data = sorted(out["data"], key=lambda d: d.get("index", 0))
    if len(data) != len(texts):
        raise EmbedError(f"{len(data)} vectors came back for {len(texts)} texts")
    vecs = []
    for d in data:
        v = d.get("embedding")
        if not isinstance(v, list) or not v:
            raise EmbedError("the answer holds no vector (is this an embedding model?)")
        vecs.append([float(x) for x in v])
    return vecs


def embed(spec: dict, texts: List[str], timeout: float = 120) -> List[List[float]]:
    """Embed with a non-CPU spec, as the memory server sees it: shortened and normalised."""
    up = spec.get("upstream") or {}
    vecs = embed_raw(up["base_url"], spec["model"], texts, upstream_key(spec),
                     spec["dims"] if up.get("send") else None, timeout)
    return [normalise(v, int(spec["dims"]), bool(up.get("truncate"))) for v in vecs]


def embed_resilient(spec: dict, texts: List[str], timeout: float = 120, _depth: int = 0) -> List[List[float]]:
    """embed(), but one text the endpoint rejects does not sink a batch: a
    rejected batch is retried text by text, and a single text still rejected
    (too long for the model's context) is shortened, up to three times. An
    unreachable endpoint or a refused key fails at once."""
    try:
        return embed(spec, texts, timeout)
    except EmbedError as e:
        if e.status is None or e.status in (401, 403, 429):
            raise
        if len(texts) > 1:
            return [embed_resilient(spec, [t], timeout)[0] for t in texts]
        if _depth < 3 and len(texts[0]) > 256:
            return embed_resilient(spec, [texts[0][: len(texts[0]) // 2]], timeout, _depth + 1)
        raise


# ── the GPU ──────────────────────────────────────────────────────────────

def detect_gpu(max_age_s: int = 600) -> dict:
    """Can the box run the GPU option? Honest, from inside the container:
    an NVIDIA device node, the driver's own nvidia-smi, and llama.cpp listing a
    Vulkan device (which needs the driver's Vulkan files, i.e. the `graphics`
    driver capability). Cached briefly; llama.cpp takes a moment to start.

    PARLEY_MEMORY_GPU_FAKE=1 (tests only) pretends a GPU is there; the server
    then runs on the CPU (-ngl 0)."""
    if os.environ.get("PARLEY_MEMORY_GPU_FAKE") == "1":
        return {"visible": True, "usable": True, "name": "test GPU (PARLEY_MEMORY_GPU_FAKE)", "fake": True, "detail": ""}
    cached = read_json(GPU_CACHE)
    if cached and time.time() - float(cached.get("at") or 0) < max_age_s:
        return {k: v for k, v in cached.items() if k != "at"}
    nodes = sorted(str(p) for p in Path("/dev").glob("nvidia[0-9]*"))
    out: Dict[str, Any] = {"visible": bool(nodes), "usable": False, "name": None, "detail": ""}
    if not nodes:
        out["detail"] = "No NVIDIA GPU is visible to the box."
    else:
        smi = shutil.which("nvidia-smi")
        if smi:
            try:
                r = subprocess.run([smi, "--query-gpu=name,memory.total", "--format=csv,noheader"],
                                   capture_output=True, text=True, timeout=10)
                if r.returncode == 0 and r.stdout.strip():
                    out["name"] = r.stdout.strip().splitlines()[0]
            except (OSError, subprocess.TimeoutExpired):
                pass
        devices: List[str] = []
        if LLAMA_SERVER.exists():
            try:
                r = subprocess.run([str(LLAMA_SERVER), "--list-devices"], capture_output=True, text=True, timeout=30)
                devices = [ln.strip() for ln in (r.stdout + r.stderr).splitlines() if re.match(r"^\s*Vulkan\d+:", ln)]
            except (OSError, subprocess.TimeoutExpired):
                devices = []
        if devices:
            out["usable"] = True
            out["name"] = out["name"] or devices[0].split(":", 1)[1].strip()
        else:
            out["detail"] = ("An NVIDIA GPU is visible, but llama.cpp cannot use it: the box needs the driver's "
                             "Vulkan files (NVIDIA_DRIVER_CAPABILITIES with graphics; distributions/hermes-box/README.md, Memory).")
    try:
        write_json(GPU_CACHE, {**out, "at": time.time()}, 0o644)
    except OSError:
        pass
    return out


def model_path() -> Path:
    return MODELS_DIR / GPU_MODEL["file"]


def model_verified() -> bool:
    """The GGUF is present and was checked against the pinned sha256 (a stamp
    beside it records the hash and size that were verified)."""
    p = model_path()
    stamp = read_json(p.with_name(p.name + ".verified")) or {}
    try:
        size = p.stat().st_size
    except OSError:
        return False
    return stamp.get("sha256") == GPU_MODEL["sha256"] and stamp.get("size") == size == GPU_MODEL["size"]


def model_url() -> str:
    g = GPU_MODEL
    return os.environ.get("PARLEY_MEMORY_GPU_URL") or f"https://huggingface.co/{g['repo']}/resolve/{g['revision']}/{g['file']}"


def sha256_file(path: Path, chunk: int = 4 << 20) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest()


def gpu_wanted() -> bool:
    """The GPU server should run: the active choice uses it, or a change in progress does."""
    if active_spec().get("option") == "gpu":
        return True
    job = read_json(JOB_FILE) or {}
    return job.get("phase") in ("queued", "download", "starting", "staging", "swapping") and \
        (job.get("target") or {}).get("option") == "gpu"


def proxy_wanted() -> bool:
    return active_spec().get("option") != "cpu"
