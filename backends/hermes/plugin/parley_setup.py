"""``/v1/setup`` — connect a chat model from Parley's first-run wizard.

The optional *setup* extension of the agent contract
(docs/ABSTRACT_AGENT_PROTOCOL.md "Optional setup extension"). Parley renders
what this module declares: whether a chat model can answer, and the ways to
connect one (a pay-as-you-go key, a ChatGPT subscription sign-in, a
self-hosted endpoint). Connecting is a Flow Parley polls, the same shape the
integrations pane already uses (parley_integration_flows.py).

Hermes is driven through its PUBLIC command line, as a subprocess with an
argv list (never a shell): ``hermes auth add`` stores a credential,
``hermes auth list`` reports the unusable ones. The CLI is the stable surface;
the Python internals behind it move between releases. Everything that talks
to the outside is injectable (``Deps``) so tests run with a fake CLI and no
network.

Secrets are write-only: a key arrives in a POST body, goes to the CLI, and is
never returned by a GET, never logged (not even truncated) and never put in a
URL. CLI output is redacted before it can reach a Flow.

``needs_setup`` is deliberately conservative — true only with positive
evidence that nothing can answer: the chat model's provider has no
credential and no configured fallback route can answer either (a
credential for an unrelated provider does not count; Hermes would not use
it). Any doubt (config unreadable, CLI missing, the chat model on an
endpoint we cannot judge) reads as "ready": the wizard must never appear
on a working install. ``chat.status`` always tells the truth about the
chat model itself; a working fallback is reported next to it.
"""
from __future__ import annotations

import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
from urllib.parse import urlparse
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from .parley_env import env_get

logger = logging.getLogger(__name__)

FLOW_TTL_S = 30 * 60
DEVICE_TIMEOUT_S = 900          # what `hermes auth add … --timeout` is given
DEVICE_GRACE_S = 30             # how long past that before we stop the process ourselves
CLI_TIMEOUT_S = 60
VALIDATE_TIMEOUT_S = 8
AUTH_LIST_CACHE_S = 60
ENDPOINT_KEY_ENV = "PARLEY_SETUP_ENDPOINT_KEY"

_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")
_URL_RE = re.compile(r"https?://[^\s\"'<>]+")
_CODE_RE = re.compile(r"\b[A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+\b")
_MODEL_RE = re.compile(r"^[A-Za-z0-9._:/@+\-]{1,200}$")
_FLOW_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


# ── the option table ─────────────────────────────────────────────────────
# Data, not code: adding a provider is a row. `provider` is Hermes' own id
# (what `hermes auth add <provider>` takes and what `model.provider` holds);
# `validator` names a cheap public check in VALIDATORS.

def _field(name: str, label: str, kind: str, required: bool, **extra: str) -> Dict[str, Any]:
    """One form field; ``kind`` is the contract's field type (secret/text/url)."""
    out: Dict[str, Any] = dict(name=name, label=label, type=kind, required=required)
    out.update(extra)
    return out


def _key_field(placeholder: str, help_url: str) -> Dict[str, Any]:
    return _field("api_key", "API key", "secret", True, placeholder=placeholder, help_url=help_url)


OPTIONS: List[Dict[str, Any]] = [
    {"id": "openrouter", "group": "key", "label": "OpenRouter", "kind": "api-key",
     "description": "One key, many models. The easiest way to start.",
     "provider": "openrouter", "validator": "openrouter",
     "default_model": "anthropic/claude-sonnet-5.5",
     "model_choices": ["anthropic/claude-sonnet-5.5", "openai/gpt-6-astra", "google/gemini-4-neon"],
     "fields": [_key_field("sk-or-…", "https://openrouter.ai/keys")]},
    {"id": "openai", "group": "key", "label": "OpenAI", "kind": "api-key",
     "description": "An OpenAI platform key, billed per use.",
     "provider": "openai-api", "validator": "openai", "default_model": "gpt-6-astra",
     "fields": [_key_field("sk-…", "https://platform.openai.com/api-keys")]},
    {"id": "anthropic", "group": "key", "label": "Anthropic", "kind": "api-key",
     "description": "An Anthropic API key, billed per use.",
     "provider": "anthropic", "validator": "anthropic", "default_model": "claude-sonnet-5",
     "fields": [_key_field("sk-ant-…", "https://console.anthropic.com/settings/keys")]},
    {"id": "gemini", "group": "key", "label": "Google Gemini", "kind": "api-key",
     "description": "A Google AI Studio key.",
     "provider": "gemini", "validator": "gemini", "default_model": "gemini-3.8-flash",
     "fields": [_key_field("AIza…", "https://aistudio.google.com/apikey")]},
    {"id": "chatgpt", "group": "subscription", "label": "ChatGPT", "kind": "device-code",
     "description": "Sign in with your ChatGPT plan. No key needed.",
     "provider": "openai-codex", "default_model": "gpt-6-astra", "fields": []},
    {"id": "endpoint", "group": "self-hosted", "label": "Your own server", "kind": "endpoint",
     "description": "Any OpenAI-compatible endpoint: llama.cpp, vLLM, LM Studio, Ollama.",
     "provider": "custom", "validator": "endpoint",
     "fields": [
         _field("base_url", "Server address", "url", True, placeholder="http://192.168.1.20:8000/v1"),
         _field("api_key", "API key (if the server needs one)", "secret", False),
         _field("model", "Model", "text", False, placeholder="leave empty to use the server's first model"),
     ]},
]

_PUBLIC_OPTION_KEYS = ("id", "group", "label", "description", "kind", "fields", "default_model", "model_choices")


def option_by_id(option_id: str) -> Optional[Dict[str, Any]]:
    return next((o for o in OPTIONS if o["id"] == option_id), None)


def public_options() -> List[Dict[str, Any]]:
    return [{k: o[k] for k in _PUBLIC_OPTION_KEYS if k in o} for o in OPTIONS]


def provider_label(provider: str) -> str:
    if provider.startswith("custom"):
        return "Your own server"
    for o in OPTIONS:
        if o["provider"] == provider:
            return "ChatGPT" if o["id"] == "chatgpt" else o["label"]
    return provider


class SetupError(ValueError):
    """Client-facing failure → HTTP 4xx (status attribute)."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def strip_ansi(text: str) -> str:
    return _ANSI_RE.sub("", text or "")


def redact(text: str, secret_values: List[str]) -> str:
    """Remove every secret from CLI/provider output before it is kept."""
    out = text or ""
    for s in sorted({v for v in secret_values if v and len(v) >= 4}, key=len, reverse=True):
        out = out.replace(s, "•••")
    return out


# ── the hermes command line ──────────────────────────────────────────────

def _hermes_home() -> str:
    try:
        from hermes_cli.config import get_hermes_home  # type: ignore
        return str(get_hermes_home())
    except Exception:
        return os.environ.get("HERMES_HOME") or str(Path.home() / ".hermes")


def resolve_hermes_argv() -> List[str]:
    """The `hermes` executable: an explicit override, PATH, then next to the
    interpreter the gateway runs on (a venv's bin/); last, the module."""
    override = (env_get("PARLEY_HERMES_BIN") or "").strip()
    if override:
        return [override]
    found = shutil.which("hermes")
    if found:
        return [found]
    beside = Path(sys.executable).parent / "hermes"
    if beside.is_file() and os.access(beside, os.X_OK):
        return [str(beside)]
    return [sys.executable, "-m", "hermes_cli.main"]


class HermesCli:
    """Runs the CLI with the gateway's own environment and HERMES_HOME.

    ``PYTHONUNBUFFERED`` matters for the device-code sign-in: with stdout a
    pipe the CLI would otherwise hold the code in its buffer until it exits.
    """

    def _env(self) -> Dict[str, str]:
        env = dict(os.environ)
        env["HERMES_HOME"] = _hermes_home()
        env["PYTHONUNBUFFERED"] = "1"
        env["NO_COLOR"] = "1"
        return env

    def run(self, args: List[str], timeout: float = CLI_TIMEOUT_S) -> Tuple[int, str]:
        try:
            p = subprocess.run(resolve_hermes_argv() + list(args), env=self._env(), stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=timeout)
            return p.returncode, p.stdout or ""
        except subprocess.TimeoutExpired as e:
            out = e.stdout.decode("utf-8", "replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
            return 124, out + "\n(timed out)"
        except OSError as e:
            return 127, f"could not run hermes: {e.__class__.__name__}"

    def spawn(self, args: List[str]) -> Any:
        return subprocess.Popen(resolve_hermes_argv() + list(args), env=self._env(), stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
                                start_new_session=True)


# ── validators (cheap, public, never blocking) ───────────────────────────
# Each returns (verdict, message[, models]): "ok", "reject" (the provider
# said no — its own words in `message`) or "unknown" (could not reach it;
# the connection goes ahead with a warning).

def _http_get(url: str, headers: Dict[str, str], timeout: float) -> Tuple[int, bytes]:
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - fixed provider hosts / user's own server
            return int(resp.status or 0), resp.read(512 * 1024)
    except urllib.error.HTTPError as e:
        try:
            body = e.read(64 * 1024)
        except Exception:
            body = b""
        return int(e.code or 0), body


def _provider_words(body: bytes, fallback: str) -> str:
    """The provider's own error text, from the usual JSON shapes."""
    try:
        data = json.loads(body.decode("utf-8", "replace"))
    except Exception:
        return fallback
    err = data.get("error") if isinstance(data, dict) else None
    if isinstance(err, dict):
        msg = err.get("message") or err.get("status") or ""
    else:
        msg = err or (data.get("message") if isinstance(data, dict) else "") or ""
    return str(msg).strip() or fallback


def _reject_or_ok(status: int, body: bytes, name: str) -> Tuple[str, str]:
    if status in (400, 401, 403):
        return "reject", _provider_words(body, f"{name} did not accept this key (HTTP {status}).")
    if 200 <= status < 300:
        return "ok", ""
    return "unknown", f"{name} answered HTTP {status}; the key was saved without being checked."


def validate_openrouter(values: Dict[str, str], http: Callable) -> Tuple[str, str]:
    headers = {"Authorization": f"Bearer {values['api_key']}"}
    status, body = http("https://openrouter.ai/api/v1/key", headers, VALIDATE_TIMEOUT_S)
    verdict, msg = _reject_or_ok(status, body, "OpenRouter")
    if verdict != "ok":
        return verdict, msg
    no_credit = "This OpenRouter key has no credit left. Add credit at openrouter.ai/settings/credits, then try again."
    try:
        data = (json.loads(body.decode("utf-8", "replace")) or {}).get("data") or {}
    except Exception:
        data = {}
    remaining = data.get("limit_remaining")
    if isinstance(remaining, (int, float)) and remaining <= 0:
        return "reject", no_credit
    # The key's own limit says nothing when it is unlimited; the account balance does.
    try:
        status, body = http("https://openrouter.ai/api/v1/credits", headers, VALIDATE_TIMEOUT_S)
        if 200 <= status < 300:
            c = (json.loads(body.decode("utf-8", "replace")) or {}).get("data") or {}
            total, used = c.get("total_credits"), c.get("total_usage")
            if isinstance(total, (int, float)) and isinstance(used, (int, float)) and total - used <= 0:
                return "reject", no_credit.replace("key", "account")
    except Exception:
        pass
    return "ok", ""


def validate_openai(values: Dict[str, str], http: Callable) -> Tuple[str, str]:
    status, body = http("https://api.openai.com/v1/models", {"Authorization": f"Bearer {values['api_key']}"}, VALIDATE_TIMEOUT_S)
    return _reject_or_ok(status, body, "OpenAI")


def validate_anthropic(values: Dict[str, str], http: Callable) -> Tuple[str, str]:
    status, body = http("https://api.anthropic.com/v1/models",
                        {"x-api-key": values["api_key"], "anthropic-version": "2023-06-01"}, VALIDATE_TIMEOUT_S)
    return _reject_or_ok(status, body, "Anthropic")


def validate_gemini(values: Dict[str, str], http: Callable) -> Tuple[str, str]:
    # The key goes in a header; Google's `?key=` form would put it in a URL.
    status, body = http("https://generativelanguage.googleapis.com/v1beta/models",
                        {"x-goog-api-key": values["api_key"]}, VALIDATE_TIMEOUT_S)
    return _reject_or_ok(status, body, "Google")


def normalize_base_url(raw: str) -> str:
    url = (raw or "").strip().rstrip("/")
    m = re.match(r"^(https?)://([^/\s@]+)(/[^\s?#]*)?$", url)
    if not m:
        raise SetupError("The server address must look like http://host:port/v1")
    return url


def probe_endpoint(values: Dict[str, str], http: Callable) -> Tuple[str, str, List[str]]:
    base = normalize_base_url(values.get("base_url", ""))
    headers = {"Authorization": f"Bearer {values['api_key']}"} if values.get("api_key") else {}
    try:
        status, body = http(f"{base}/models", headers, VALIDATE_TIMEOUT_S)
    except Exception as e:
        return "unknown", f"Could not reach {base} ({e.__class__.__name__}).", []
    if status in (401, 403):
        return "reject", _provider_words(body, f"The server refused the key (HTTP {status})."), []
    if not 200 <= status < 300:
        return "unknown", f"{base}/models answered HTTP {status}.", []
    try:
        data = json.loads(body.decode("utf-8", "replace"))
        rows = data.get("data") if isinstance(data, dict) else data
        models = [str(r.get("id")) for r in (rows or []) if isinstance(r, dict) and r.get("id")]
    except Exception:
        models = []
    return "ok", "", models[:200]


VALIDATORS: Dict[str, Callable[[Dict[str, str], Callable], Tuple[str, str]]] = {
    "openrouter": validate_openrouter, "openai": validate_openai,
    "anthropic": validate_anthropic, "gemini": validate_gemini,
}


# ── injectable collaborators ─────────────────────────────────────────────

def _activate_model(provider: str, model: str, base_url: str = "", key_env: str = "") -> None:
    try:
        from . import parley_route_settings as rs
        rs.apply_model_connection(provider, model, base_url=base_url, key_env=key_env)
        return
    except Exception as e:
        logger.warning("[parley] setup: config writer unavailable (%s); using `hermes config set`", e.__class__.__name__)
    # Public fallback for a hermes whose Python config helpers have moved.
    pairs = [("model.provider", provider), ("model.default", model)]
    if base_url:
        pairs.append(("model.base_url", base_url))
    if key_env:
        pairs.append(("model.key_env", key_env))
    for key, value in pairs:
        rc, out = deps.cli.run(["config", "set", key, value])
        if rc != 0:
            raise RuntimeError(f"could not set {key}: {_tail(out)}")


def _save_env_secret(name: str, value: str) -> None:
    from hermes_cli.config import save_env_value  # type: ignore
    save_env_value(name, value)


def _read_config() -> Optional[Dict[str, Any]]:
    """The hermes config as a dict; None when it cannot be read (→ in doubt)."""
    try:
        import yaml
        from hermes_cli.config import get_config_path  # type: ignore
        path = get_config_path()
        if not path.exists():
            return {}
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception as e:
        logger.debug("[parley] setup: config unreadable: %s", e)
        return None


def _inprocess_credentialed(provider: str) -> Optional[bool]:
    """hermes' own read-only auth status for one provider (what the
    Integrations pane already reads). None = cannot tell."""
    try:
        from hermes_cli.auth import get_auth_status  # type: ignore
        st = get_auth_status(provider) or {}
    except Exception:
        return None
    return bool(st.get("logged_in") or st.get("configured"))


class Deps:
    """Everything that leaves the process. Tests replace the attributes."""

    def __init__(self) -> None:
        self.cli: Any = HermesCli()
        self.http: Callable[[str, Dict[str, str], float], Tuple[int, bytes]] = _http_get
        self.activate: Callable[..., None] = _activate_model
        self.save_env_secret: Callable[[str, str], None] = _save_env_secret
        self.read_config: Callable[[], Optional[Dict[str, Any]]] = _read_config
        self.credentialed: Callable[[str], Optional[bool]] = _inprocess_credentialed


deps = Deps()


# ── status: can a chat model answer? ─────────────────────────────────────

_HEADER_RE = re.compile(r"^(\S+) \((\d+) credentials?\):\s*$")
_ROW_RE = re.compile(r"^\s+#\d+\s+(.*\S)\s*$")
_UNUSABLE_RE = re.compile(r"\b(exhausted|rate-limited)\b.*$")


def parse_auth_list(text: str) -> Dict[str, List[Dict[str, Any]]]:
    """`hermes auth list` → {provider: [{"unusable": bool, "detail": str}]}."""
    out: Dict[str, List[Dict[str, Any]]] = {}
    current: Optional[str] = None
    for raw in strip_ansi(text).splitlines():
        h = _HEADER_RE.match(raw)
        if h:
            current = h.group(1)
            out.setdefault(current, [])
            continue
        r = _ROW_RE.match(raw)
        if r and current:
            m = _UNUSABLE_RE.search(r.group(1))
            detail = m.group(0).replace("←", "").strip() if m else ""
            out[current].append({"unusable": bool(m), "detail": detail})
        elif not raw.strip():
            current = None
    return out


_auth_cache: Dict[str, Any] = {"at": 0.0, "value": None}
_auth_lock = threading.Lock()


def invalidate_status_cache() -> None:
    with _auth_lock:
        _auth_cache["at"] = 0.0


def auth_list() -> Optional[Dict[str, List[Dict[str, Any]]]]:
    """Parsed `hermes auth list`, cached briefly. None = the CLI did not answer."""
    with _auth_lock:
        if time.time() - _auth_cache["at"] < AUTH_LIST_CACHE_S:
            return _auth_cache["value"]
    rc, out = deps.cli.run(["auth", "list"], 30)
    value = parse_auth_list(out) if rc == 0 else None
    if rc != 0:
        logger.info("[parley] setup: `hermes auth list` exited %s", rc)
    with _auth_lock:
        _auth_cache.update(at=time.time(), value=value)
    return value


def _model_block(cfg: Dict[str, Any]) -> Tuple[str, str, str]:
    raw = cfg.get("model")
    if isinstance(raw, dict):
        return (str(raw.get("provider") or "").strip(), str(raw.get("default") or raw.get("model") or "").strip(),
                str(raw.get("base_url") or "").strip())
    return "", (raw.strip() if isinstance(raw, str) else ""), ""


_HOSTED_PROVIDER_HOSTS = (
    "openrouter.ai", "api.openai.com", "chatgpt.com", "api.anthropic.com",
    "generativelanguage.googleapis.com",
)


def _is_hosted_provider_url(base_url: str) -> bool:
    host = (urlparse(base_url).hostname or "").lower()
    return any(host == h or host.endswith("." + h) for h in _HOSTED_PROVIDER_HOSTS)


def chat_status(detail: bool = False) -> Tuple[Dict[str, Any], bool]:
    """(chat slot, needs_setup). ``detail`` also asks the CLI whether a
    present credential is unusable (out of credit, rate-limited); without it
    a credentialed provider is answered from the in-process status alone, so
    a working install never pays for a subprocess at page load."""
    if (env_get("PARLEY_SETUP_WIZARD") or "").strip().lower() in ("0", "false", "off"):
        return {"status": "ready"}, False
    cfg = deps.read_config()
    if cfg is None:
        return {"status": "ready"}, False
    provider, model, base_url = _model_block(cfg)
    chat: Dict[str, Any] = {"status": "ready"}
    if provider:
        chat["provider"] = provider
        chat["provider_label"] = provider_label(provider)
    if model:
        chat["model"] = model
    # A self-hosted endpoint has no credential we can judge. A base_url that
    # points at a hosted provider is not one: a fresh Hermes config ships
    # `provider: auto` + OpenRouter's URL with no key at all, and that blank
    # install is exactly the case the wizard exists for.
    if provider.startswith("custom") or (base_url and not _is_hosted_provider_url(base_url)):
        return chat, False
    named = bool(provider) and provider != "auto"
    known = deps.credentialed(provider) if named else None
    if known and not detail:
        return chat, False
    listed = auth_list()
    if listed is None:
        return chat, False                      # no CLI → cannot tell → never gate
    mine = listed.get(provider, []) if named else [c for rows in listed.values() for c in rows]
    if mine and all(c["unusable"] for c in mine):
        chat["status"] = "error"
        chat["detail"] = next((c["detail"] for c in mine if c["detail"]), "credential unusable")
        return chat, False
    if mine or known:
        return chat, False
    # The chat model cannot answer. A credential for some OTHER provider does
    # not change that: Hermes only moves to another provider through the
    # configured fallback chain (2026-12-28: a box with no model sign-in said
    # "ready" because the chain's local server had a placeholder key, while
    # that server was down). So: the truth in chat.status, and the wizard
    # unless a fallback route can actually answer.
    chat["status"] = "missing"
    fallback = _working_fallback(cfg, listed)
    if fallback is not None:
        chat["fallback"] = fallback
        return chat, False
    return chat, True


FALLBACK_PROBE_TIMEOUT_S = 2.0


def _fallback_entries(cfg: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The configured fallback routes, in order: ``fallback_providers`` then the
    legacy ``fallback_model`` (each a dict or a list of dicts with provider + model)."""
    out: List[Dict[str, Any]] = []
    for key in ("fallback_providers", "fallback_model"):
        raw = cfg.get(key)
        items = raw if isinstance(raw, list) else [raw] if isinstance(raw, dict) else []
        for entry in items:
            if (isinstance(entry, dict) and str(entry.get("provider") or "").strip()
                    and str(entry.get("model") or "").strip()):
                out.append(entry)
    return out


def _fallback_base_url(cfg: Dict[str, Any], entry: Dict[str, Any]) -> str:
    url = str(entry.get("base_url") or "").strip()
    provider = str(entry.get("provider") or "").strip()
    if url or not provider.startswith("custom:"):
        return url
    # `custom:<name>` without its own base_url: the named entry under `providers:`.
    named = (cfg.get("providers") or {}).get(provider.split(":", 1)[1])
    if isinstance(named, dict):
        return str(named.get("base_url") or named.get("url") or named.get("api") or "").strip()
    return ""


def _endpoint_answers(base_url: str) -> bool:
    """A server answers at ``base_url`` (any HTTP reply below 500 counts — a 401
    still means something is listening). Connection refused / timeout = no."""
    try:
        status, _ = deps.http(base_url.rstrip("/") + "/models", {}, FALLBACK_PROBE_TIMEOUT_S)
    except Exception:
        return False
    return 0 < int(status or 0) < 500


def _working_fallback(cfg: Dict[str, Any],
                      listed: Dict[str, List[Dict[str, Any]]]) -> Optional[Dict[str, Any]]:
    """The first fallback route that can answer, as {provider, provider_label,
    model}; None when there is none. A self-hosted route counts when its server
    answers now; a hosted provider when it holds a usable credential."""
    for entry in _fallback_entries(cfg):
        provider = str(entry["provider"]).strip()
        base_url = _fallback_base_url(cfg, entry)
        if provider.startswith("custom") or (base_url and not _is_hosted_provider_url(base_url)):
            ok = bool(base_url) and _endpoint_answers(base_url)
        else:
            rows = listed.get(provider, [])
            ok = any(not c["unusable"] for c in rows) or (not rows and bool(deps.credentialed(provider)))
        if ok:
            return {"provider": provider, "provider_label": provider_label(provider),
                    "model": str(entry["model"]).strip()}
    return None


def setup_document(detail: bool = False) -> Dict[str, Any]:
    chat, needs = chat_status(detail)
    return {"object": "setup", "needs_setup": needs, "chat": chat, "options": public_options()}


# ── flows ────────────────────────────────────────────────────────────────

def _now() -> float:
    return time.time()


def _tail(text: str, lines: int = 3) -> str:
    rows = [ln.strip() for ln in strip_ansi(text).splitlines() if ln.strip()]
    return " ".join(rows[-lines:])[:600] or "no output"


class SetupFlow:
    def __init__(self, option: Dict[str, Any]):
        self.flow_id = secrets.token_urlsafe(18)
        self.option_id = option["id"]
        self.kind = option["kind"]
        self.status = "starting"
        self.message = ""
        self.error: Optional[str] = None
        self.verification_url: Optional[str] = None
        self.user_code: Optional[str] = None
        self.expires_at: Optional[float] = None
        self.created_at = _now()
        self.updated_at = self.created_at
        self.proc: Any = None
        self.cancelled = False
        self.done = threading.Event()
        self._lock = threading.Lock()

    def set(self, status: str, *, message: str = "") -> None:
        with self._lock:
            if self.done.is_set():
                return
            self.status = status
            if message:
                self.message = message
            self.updated_at = _now()

    def finish(self, status: str, *, error: str = "", message: str = "") -> None:
        with self._lock:
            if self.done.is_set():
                return
            self.status, self.error = status, (error or None)
            if message:
                self.message = message
            self.updated_at = _now()
            self.done.set()
        invalidate_status_cache()

    def view(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"flow_id": self.flow_id, "kind": self.kind, "option_id": self.option_id,
                               "status": self.status, "created_at": self.created_at, "updated_at": self.updated_at}
        for key in ("message", "error", "verification_url", "user_code", "expires_at"):
            value = getattr(self, key)
            if value:
                out[key] = value
        return out


_flows: Dict[str, SetupFlow] = {}
_flows_lock = threading.Lock()


def _stop(flow: SetupFlow) -> None:
    proc = flow.proc
    if proc is not None:
        try:
            if proc.poll() is None:
                proc.terminate()
        except Exception:
            logger.debug("[parley] setup: terminate failed", exc_info=True)


def _gc() -> None:
    cutoff = _now() - FLOW_TTL_S
    with _flows_lock:
        stale = [f for f in _flows.values() if f.created_at < cutoff]
        for f in stale:
            _flows.pop(f.flow_id, None)
    for f in stale:
        if not f.done.is_set():
            f.cancelled = True
            _stop(f)
            f.finish("cancelled", error="Expired")


def get_flow(flow_id: str) -> Optional[SetupFlow]:
    _gc()
    return _flows.get(flow_id)


def cancel_flow(flow_id: str) -> Dict[str, Any]:
    flow = get_flow(flow_id)
    if flow is None:
        return {"ok": True, "status": "expired"}
    if not flow.done.is_set():
        flow.cancelled = True
        _stop(flow)
        flow.finish("cancelled", error="Cancelled")
    return {"ok": True, "status": flow.status}


def _register(flow: SetupFlow) -> None:
    """One connection attempt at a time: starting another ends the live one
    (the user picked a different option; an abandoned sign-in must not keep
    a CLI process waiting for fifteen minutes)."""
    _gc()
    with _flows_lock:
        live = [f for f in _flows.values() if not f.done.is_set()]
        _flows[flow.flow_id] = flow
    for f in live:
        f.cancelled = True
        _stop(f)
        f.finish("cancelled", error="Replaced by a newer attempt")


def _clean_values(option: Dict[str, Any], values: Any) -> Dict[str, str]:
    if not isinstance(values, dict):
        values = {}
    out: Dict[str, str] = {}
    for field in option.get("fields") or []:
        name = field["name"]
        raw = values.get(name)
        v = raw.strip() if isinstance(raw, str) else ""
        if len(v) > 4096 or any(ord(ch) < 32 for ch in v):
            raise SetupError(f"{field['label']}: not a valid value")
        if field.get("required") and not v:
            raise SetupError(f"{field['label']} is required")
        if v:
            out[name] = v
    return out


def _clean_model(model: Any, fallback: str) -> str:
    m = model.strip() if isinstance(model, str) else ""
    if m and not _MODEL_RE.match(m):
        raise SetupError("That model name is not valid")
    return m or fallback


def _connected_message(option: Dict[str, Any], model: str, warning: str = "") -> str:
    name = "ChatGPT" if option["id"] == "chatgpt" else option["label"]
    msg = f"Connected: {name} · {model}"
    return f"{msg}. {warning}" if warning else msg


def _run_key_flow(flow: SetupFlow, option: Dict[str, Any], values: Dict[str, str], model: str) -> None:
    secret_values = [values.get("api_key", "")]
    try:
        flow.set("verifying", message=f"Checking the key with {option['label']}…")
        warning = ""
        validator = VALIDATORS.get(option.get("validator") or "")
        if validator is not None:
            try:
                verdict, msg = validator(values, deps.http)
            except Exception as e:  # network trouble never blocks a connection
                verdict, msg = "unknown", f"Could not reach {option['label']} to check the key ({e.__class__.__name__})."
            if verdict == "reject":
                flow.finish("error", error=redact(msg, secret_values))
                return
            if verdict == "unknown":
                warning = msg
                logger.info("[parley] setup: %s validation inconclusive; continuing", option["id"])
        if flow.cancelled:
            return
        # `--api-key=VALUE` as ONE argv element: no shell, and a key that
        # begins with '-' cannot be read as another flag.
        rc, out = deps.cli.run(["auth", "add", option["provider"], "--type", "api-key", f"--api-key={values['api_key']}"])
        if rc != 0:
            logger.warning("[parley] setup: `hermes auth add %s` exited %s", option["provider"], rc)
            flow.finish("error", error=redact(_tail(out), secret_values))
            return
        deps.activate(option["provider"], model)
        flow.finish("done", message=redact(_connected_message(option, model, warning), secret_values))
    except Exception as e:
        logger.error("[parley] setup: %s flow failed: %s", option["id"], e.__class__.__name__)
        flow.finish("error", error=redact(str(e) or e.__class__.__name__, secret_values))


def _run_endpoint_flow(flow: SetupFlow, option: Dict[str, Any], values: Dict[str, str], model: str) -> None:
    secret_values = [values.get("api_key", "")]
    try:
        flow.set("verifying", message="Asking the server for its models…")
        verdict, msg, models = probe_endpoint(values, deps.http)
        if verdict == "reject":
            flow.finish("error", error=redact(msg, secret_values))
            return
        chosen = model or values.get("model") or (models[0] if models else "")
        if not chosen:
            flow.finish("error", error=redact((msg + " " if msg else "") + "Enter the model name the server should use.", secret_values))
            return
        if models and chosen not in models:
            flow.finish("error", error=f"The server does not list a model called '{chosen}'. It offers: {', '.join(models[:8])}")
            return
        if flow.cancelled:
            return
        key_env = ""
        if values.get("api_key"):
            deps.save_env_secret(ENDPOINT_KEY_ENV, values["api_key"])
            key_env = ENDPOINT_KEY_ENV
        base = normalize_base_url(values["base_url"])
        deps.activate(option["provider"], chosen, base_url=base, key_env=key_env)
        flow.finish("done", message=redact(_connected_message(option, chosen, msg if verdict == "unknown" else ""), secret_values))
    except SetupError as e:
        flow.finish("error", error=str(e))
    except Exception as e:
        logger.error("[parley] setup: endpoint flow failed: %s", e.__class__.__name__)
        flow.finish("error", error=redact(str(e) or e.__class__.__name__, secret_values))


def _read_device_output(flow: SetupFlow, tail: List[str]) -> None:
    """Follow the CLI's output: the sign-in page, then the code. The lines
    arrive wrapped in colour codes; each value sits on the line after its
    instruction."""
    expect = ""
    for raw in flow.proc.stdout:
        line = strip_ansi(raw).strip()
        if not line:
            continue
        tail.append(line)
        del tail[:-12]
        low = line.lower()
        url = _URL_RE.search(line)
        if "open this url" in low:
            expect = "url"
        elif "enter this code" in low:
            expect = "code"
        if url and not flow.verification_url:
            flow.verification_url = url.group(0).rstrip(".,)")
            expect = ""
        elif expect == "code" and "enter this code" not in low and not flow.user_code:
            m = _CODE_RE.search(line)
            flow.user_code = m.group(0) if m else line[:40]
            expect = ""
        if flow.verification_url and flow.user_code and flow.status == "starting":
            flow.set("waiting", message="Waiting for you to approve the sign-in…")


def _run_device_flow(flow: SetupFlow, option: Dict[str, Any], model: str) -> None:
    tail: List[str] = []
    timer: Optional[threading.Timer] = None
    timed_out = threading.Event()
    try:
        flow.proc = deps.cli.spawn(["auth", "add", option["provider"], "--type", "oauth", "--no-browser",
                                    "--timeout", str(int(DEVICE_TIMEOUT_S))])
        flow.expires_at = flow.created_at + DEVICE_TIMEOUT_S

        def _expire() -> None:
            timed_out.set()
            _stop(flow)
        timer = threading.Timer(DEVICE_TIMEOUT_S + DEVICE_GRACE_S, _expire)
        timer.daemon = True
        timer.start()
        if flow.cancelled:           # cancelled between register and spawn
            _stop(flow)
        _read_device_output(flow, tail)
        rc = flow.proc.wait()
        if flow.cancelled:
            flow.finish("cancelled", error="Cancelled")
        elif timed_out.is_set():
            flow.finish("error", error="The sign-in code expired before it was approved. Start again for a new code.")
        elif rc == 0:
            deps.activate(option["provider"], model)
            flow.finish("done", message=_connected_message(option, model))
        else:
            logger.warning("[parley] setup: `hermes auth add %s` exited %s", option["provider"], rc)
            noise = ("open this url", "enter this code", "to continue", "waiting for sign-in")
            words = [ln for ln in tail if not any(n in ln.lower() for n in noise)
                     and ln != flow.user_code and ln != flow.verification_url]
            flow.finish("error", error=" ".join(words[-3:])[:600] or f"The sign-in did not finish (exit {rc}).")
    except Exception as e:
        logger.error("[parley] setup: sign-in flow failed: %s", e.__class__.__name__)
        flow.finish("error", error=str(e) or e.__class__.__name__)
    finally:
        if timer is not None:
            timer.cancel()


def start_connect(option_id: Any, values: Any, model: Any = None) -> Dict[str, Any]:
    option = option_by_id(option_id if isinstance(option_id, str) else "")
    if option is None:
        raise SetupError("unknown option", 404)
    clean = _clean_values(option, values)
    chosen = _clean_model(model, option.get("default_model") or "")
    flow = SetupFlow(option)
    _register(flow)
    if option["kind"] == "device-code":
        target, args = _run_device_flow, (flow, option, chosen)
    elif option["kind"] == "endpoint":
        normalize_base_url(clean.get("base_url", ""))
        target, args = _run_endpoint_flow, (flow, option, clean, chosen)
    else:
        target, args = _run_key_flow, (flow, option, clean, chosen)
    logger.info("[parley] setup: connect started (option=%s)", option["id"])
    threading.Thread(target=target, args=args, daemon=True, name=f"parley-setup-{option['id']}").start()
    return flow.view()


def probe(option_id: Any, values: Any) -> Dict[str, Any]:
    """What an `endpoint` option's server offers, before connecting."""
    option = option_by_id(option_id if isinstance(option_id, str) else "")
    if option is None or option["kind"] != "endpoint":
        raise SetupError("this option has nothing to look up", 400)
    clean = _clean_values(option, values)
    verdict, msg, models = probe_endpoint(clean, deps.http)
    return {"ok": verdict == "ok", "models": models, "detail": redact(msg, [clean.get("api_key", "")])}


# ── HTTP ─────────────────────────────────────────────────────────────────

def _routes():
    from . import parley_route_health as rh
    return rh


async def _guard(adapter, request):
    from aiohttp import web
    if _routes()._unauthorized(adapter, request):
        return web.Response(status=401, text="invalid token")
    return None


async def handle_setup(adapter, request):
    from aiohttp import web
    denied = await _guard(adapter, request)
    if denied is not None:
        return denied
    rh = _routes()
    try:
        doc = await rh._in_executor(setup_document, request.query.get("detail") in ("1", "true"))
    except Exception:
        # A broken probe must never gate a working install.
        logger.exception("[parley] setup status failed")
        doc = {"object": "setup", "needs_setup": False, "chat": {"status": "ready"}, "options": public_options()}
    return web.json_response(doc)


async def _call(adapter, request, fn):
    from aiohttp import web
    denied = await _guard(adapter, request)
    if denied is not None:
        return denied
    rh = _routes()
    body = await rh._json_body(request)
    try:
        return web.json_response(await rh._in_executor(fn, body))
    except SetupError as e:
        return rh._err(web, e.status, "invalid_request_error", str(e))
    except Exception as e:
        logger.error("[parley] setup request failed: %s", e.__class__.__name__)
        return rh._err(web, 500, "server_error", "setup request failed")


async def handle_connect(adapter, request):
    return await _call(adapter, request, lambda b: start_connect(b.get("option_id"), b.get("values"), b.get("model")))


async def handle_probe(adapter, request):
    return await _call(adapter, request, lambda b: probe(b.get("option_id"), b.get("values")))


async def handle_flow(adapter, request, cancel: bool):
    from aiohttp import web
    denied = await _guard(adapter, request)
    if denied is not None:
        return denied
    flow_id = request.match_info.get("flow_id", "")
    if not _FLOW_ID_RE.match(flow_id):
        return _routes()._err(web, 400, "invalid_request_error", "invalid flow id")
    if cancel:
        return web.json_response(cancel_flow(flow_id))
    flow = get_flow(flow_id)
    if flow is None:
        return _routes()._err(web, 404, "not_found", "no such flow (expired?)")
    return web.json_response(flow.view())


def register_setup_routes(app, adapter) -> None:
    app.router.add_get("/v1/setup", lambda r: handle_setup(adapter, r))
    app.router.add_post("/v1/setup/connect", lambda r: handle_connect(adapter, r))
    app.router.add_post("/v1/setup/probe", lambda r: handle_probe(adapter, r))
    app.router.add_get("/v1/setup/flows/{flow_id}", lambda r: handle_flow(adapter, r, False))
    app.router.add_post("/v1/setup/flows/{flow_id}/cancel", lambda r: handle_flow(adapter, r, True))
