"""``/v1/llm/*`` — an OpenAI-compatible relay to the model the agent is connected to.

For helpers that run beside the agent and need a language model of their own,
first of all the Parley box's long-term memory server (Hindsight), which
extracts facts from every conversation with an LLM. The relay answers with
whatever model Hermes is connected to right now (a ChatGPT sign-in, an API
key, a self-hosted server), so the helper follows the setup wizard with no
setup of its own, and Hermes stays the ONLY consumer of its credentials: a
ChatGPT/Codex sign-in is a single-consumer token family, and a second program
refreshing the same tokens logs both out.

Why not Hermes' own OpenAI-compatible API server (``API_SERVER_*``): every
request there is a full agent turn — the core system prompt and tools around
the caller's prompt, ``response_format`` dropped, the turn persisted as an
``api_server`` session, and the memory provider recalling into and retaining
from it. A memory server extracting through it would write its own extraction
prompts back into memory (recursion). This relay makes bounded calls
through Hermes' auxiliary client — the host-owned path plugins use for their
own LLM calls (``ctx.llm``): no agent loop, no session, no memory hooks.

Some Hermes transports silently drop response_format. For json_schema and
json_object we also prompt for JSON and validate every choice locally (type,
required, properties, items, enum and additionalProperties false). Status
counts structured requests (json_enforced), successful retries (json_repaired)
and replies still invalid after one retry (json_failed, HTTP 502).

Off unless ``PARLEY_LLM_RELAY`` is truthy (the box sets it). Every route
needs the platform bearer token; the adapter binds loopback.

  GET  /v1/llm/models            → the connected model (no LLM call)
  POST /v1/llm/chat/completions  → chat.completion (non-streaming; tools and
                                   response_format pass through)
  GET  /v1/llm/status            → call counters + last error, for health checks;
                                   also which memory client this gateway imports
                                   (``memory_client``: the box pins it, and a
                                   client/server skew once dropped every save)

Env:
  PARLEY_LLM_RELAY                    1/true to serve the routes
  PARLEY_LLM_RELAY_MAX_TOKENS         cap on max_tokens (default 16384): callers
                                      such as Hindsight ask for 64000, which a
                                      hosted model with a smaller output cap rejects
  PARLEY_LLM_RELAY_REASONING_EFFORT   effort when the caller names none (default low;
                                      "none" turns reasoning off, "" leaves Hermes' own)
  PARLEY_LLM_RELAY_TIMEOUT            seconds per call (default 300)
  PARLEY_LLM_RELAY_CONCURRENCY        calls in flight at once (default 2)
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sys
import threading
import time
import uuid
from typing import Any, Awaitable, Callable, Dict, List, Optional

logger = logging.getLogger(__name__)

_EFFORTS = ("minimal", "low", "medium", "high", "xhigh")
_ERROR_MAX = 300

# Injectable for tests: () -> Optional[bool], whether a model can answer.
_ready_probe: Callable[[], Optional[bool]] = lambda: model_ready()

# Injectable for tests: an async callable taking async_call_llm's keyword
# arguments. None = Hermes' own agent.auxiliary_client.async_call_llm.
_caller: Optional[Callable[..., Awaitable[Any]]] = None
_semaphore: Optional[asyncio.Semaphore] = None
_semaphore_loop: Optional[asyncio.AbstractEventLoop] = None

_stats_lock = threading.Lock()
_stats: Dict[str, Any] = {}


def _reset_stats() -> None:
    with _stats_lock:
        _stats.clear()
        _stats.update(json_enforced=0, json_repaired=0, json_failed=0,
                      calls_ok=0, calls_failed=0, calls_idle=0, last_ok_at=None, last_error=None,
                      last_error_at=None, last_model=None, last_ms=None, started_at=time.time())


_reset_stats()


def enabled() -> bool:
    return (os.environ.get("PARLEY_LLM_RELAY") or "").strip().lower() in ("1", "true", "yes", "on")


def _int_env(name: str, default: int, lo: int) -> int:
    try:
        return max(lo, int(os.environ.get(name, "") or default))
    except ValueError:
        return default


_PLACEHOLDER_MODELS = frozenset({"parley-relay", "hermes", "default", "auto"})


class RelayError(Exception):
    def __init__(self, status: int, kind: str, message: str):
        super().__init__(message)
        self.status, self.kind, self.message = status, kind, message


# ── request / response translation (pure) ────────────────────────────────

def plan_call(body: Any) -> Dict[str, Any]:
    """OpenAI chat-completions body → async_call_llm kwargs. Raises RelayError(400)."""
    if not isinstance(body, dict):
        raise RelayError(400, "invalid_request_error", "body must be a JSON object")
    if body.get("stream"):
        raise RelayError(400, "invalid_request_error", "stream is not supported by this relay")
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages or not all(isinstance(m, dict) for m in messages):
        raise RelayError(400, "invalid_request_error", "messages must be a non-empty list of objects")
    extra: Dict[str, Any] = {}
    # A caller may name another model of the SAME connected provider (a faster/smaller one for latency-critical
    # callers such as a voice supervisor). Placeholder names keep the connected model.
    requested = body.get("model")
    model_override = None
    if isinstance(requested, str) and requested.strip() and requested.strip().lower() not in _PLACEHOLDER_MODELS:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/\-]{0,95}", requested.strip()):
            raise RelayError(400, "invalid_request_error", "model is not a valid model id")
        model_override = requested.strip()
    if isinstance(body.get("response_format"), dict):
        extra["response_format"] = body["response_format"]
    tools = body.get("tools") if isinstance(body.get("tools"), list) and body.get("tools") else None
    if tools is not None and body.get("tool_choice") not in (None, "auto"):
        extra["tool_choice"] = body["tool_choice"]
    cap = _int_env("PARLEY_LLM_RELAY_MAX_TOKENS", 16384, 256)
    asked = body.get("max_completion_tokens", body.get("max_tokens"))
    max_tokens = None
    if asked is not None:
        try:
            max_tokens = min(int(asked), cap)
        except (TypeError, ValueError):
            raise RelayError(400, "invalid_request_error", "max_tokens must be an integer")
    temperature = body.get("temperature")
    if temperature is not None and not isinstance(temperature, (int, float)):
        raise RelayError(400, "invalid_request_error", "temperature must be a number")
    effort = str(body.get("reasoning_effort") or "").strip().lower()
    if not effort:
        effort = (os.environ.get("PARLEY_LLM_RELAY_REASONING_EFFORT", "low") or "").strip().lower()
    reasoning = None
    if effort == "none":
        reasoning = {"enabled": False}
    elif effort in _EFFORTS:
        reasoning = {"enabled": True, "effort": effort}
    cap_seconds = _int_env("PARLEY_LLM_RELAY_TIMEOUT", 300, 1)
    timeout = body.get("timeout", cap_seconds)
    if type(timeout) not in (float, int) or not 0 < timeout < float("inf"):
        raise RelayError(400, "invalid_request_error", "timeout must be positive seconds")
    return dict(task=None, **({"model": model_override} if model_override else {}),
                messages=[dict(m) for m in messages], temperature=temperature,
                max_tokens=max_tokens, tools=tools, extra_body=extra or None, reasoning_config=reasoning,
                timeout=float(min(timeout, cap_seconds)))


def _get(obj: Any, key: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _content_text(content: Any) -> Optional[str]:
    if content is None or isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = [_get(p, "text") for p in content if _get(p, "type") in ("text", "output_text")]
        return "".join(p for p in parts if isinstance(p, str))
    return str(content)


def _tool_calls(raw: Any) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for i, call in enumerate(raw or []):
        fn = _get(call, "function") or {}
        args = _get(fn, "arguments")
        if args is not None and not isinstance(args, str):
            args = json.dumps(args, ensure_ascii=False)
        out.append({"id": _get(call, "id") or f"call_{i}", "type": "function",
                    "function": {"name": _get(fn, "name") or "", "arguments": args or "{}"}})
    return out


def completion_to_dict(response: Any, fallback_model: str) -> Dict[str, Any]:
    """Any OpenAI-shaped response object (SDK model, namespace, dict) → chat.completion JSON."""
    choices = []
    for i, choice in enumerate(_get(response, "choices") or []):
        msg = _get(choice, "message") or {}
        message: Dict[str, Any] = {"role": "assistant", "content": _content_text(_get(msg, "content"))}
        calls = _tool_calls(_get(msg, "tool_calls"))
        if calls:
            message["tool_calls"] = calls
        finish = _get(choice, "finish_reason") or ("tool_calls" if calls else "stop")
        choices.append({"index": i, "message": message, "finish_reason": finish})
    if not choices:
        raise RelayError(502, "upstream_error", "the model returned no choices")
    usage = _get(response, "usage")
    u = {}
    for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
        v = _get(usage, key) if usage is not None else None
        if isinstance(v, int):
            u[key] = v
    return {"id": str(_get(response, "id") or f"chatcmpl-{uuid.uuid4().hex[:24]}"),
            "object": "chat.completion", "created": int(_get(response, "created") or time.time()),
            "model": str(_get(response, "model") or fallback_model), "choices": choices,
            **({"usage": u} if u else {})}


def _json_schema(kwargs: Dict[str, Any]) -> Optional[dict]:
    """Add a fallback instruction without removing the native response format."""
    fmt = (kwargs["extra_body"] or {}).get("response_format", {})
    if fmt.get("type") == "json_object":
        schema = {"type": "object"}
        instruction = "Reply with ONLY a single JSON object (no prose, no code fences)."
    elif fmt.get("type") == "json_schema":
        schema = _get(fmt.get("json_schema"), "schema")
        if not isinstance(schema, dict):
            raise RelayError(400, "invalid_request_error", "response_format.json_schema.schema must be an object")
        instruction = ("Reply with ONLY a JSON value (no prose, no code fences) that conforms to "
                       "this JSON Schema: " + json.dumps(schema, separators=(",", ":")))
    else:
        return None
    messages = kwargs["messages"]
    first = messages[0]
    if first.get("role") == "system" and isinstance(first.get("content"), str):
        first["content"] += "\n\n" + instruction
    else:
        messages.insert(0, {"role": "system", "content": instruction})
    return schema


def _validate_json(value: Any, schema: dict, path: str = "$") -> None:
    """Check the subset of JSON Schema used by the relay's callers."""
    expected = schema.get("type")
    if expected is not None:
        matches = {
            "object": isinstance(value, dict), "array": isinstance(value, list),
            "string": isinstance(value, str), "boolean": isinstance(value, bool),
            "null": value is None, "number": type(value) in (int, float),
            "integer": type(value) is int or (isinstance(value, float) and value.is_integer()),
        }
        types = expected if isinstance(expected, list) else [expected]
        if not any(matches.get(t) for t in types):
            raise ValueError(f"{path}: expected {expected}")
    if "enum" in schema and not any(
        value == option and isinstance(value, bool) == isinstance(option, bool)
        for option in schema["enum"]
    ):
        raise ValueError(f"{path}: value outside enum")
    if isinstance(value, dict):
        props = schema.get("properties", {})
        for key in schema.get("required", []):
            if key not in value:
                raise ValueError(f"{path}: missing required property {key}")
        for key, child in value.items():
            if key in props:
                _validate_json(child, props[key], f"{path}.{key}")
            elif schema.get("additionalProperties") is False:
                raise ValueError(f"{path}: unexpected property")
    elif isinstance(value, list) and isinstance(schema.get("items"), dict):
        for index, child in enumerate(value):
            _validate_json(child, schema["items"], f"{path}[{index}]")


def _normalized_json(content: Optional[str], schema: dict) -> str:
    text = (content or "").strip()
    if text.startswith("```"):
        text = text[3:].removeprefix("json").removesuffix("```").strip()
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        # Decode from the outer opener only. Never salvage a nested object
        # from a truncated reply. raw_decode respects brackets inside strings.
        start = next((i for i, ch in enumerate(text) if ch in "[{"), None)
        if start is None:
            raise ValueError("no JSON value found")
        value, _ = json.JSONDecoder().raw_decode(text, start)
    _validate_json(value, schema)
    return json.dumps(value, allow_nan=False)


async def _structured_completion(kwargs: Dict[str, Any], model: str, schema: dict) -> Dict[str, Any]:
    with _stats_lock:
        _stats["json_enforced"] += 1
    for attempt in range(2):
        response = await _call(kwargs)
        try:
            out = completion_to_dict(response, model)
            for choice in out["choices"]:
                msg = choice["message"]
                msg["content"] = _normalized_json(msg["content"], schema)
        except (ValueError, RecursionError, RelayError) as exc:
            reason = str(exc)[:_ERROR_MAX]
            if attempt:
                with _stats_lock:
                    _stats["json_failed"] += 1
                raise RelayError(502, "invalid_response_error", f"Invalid JSON response: {reason}") from exc
            correction = f"Your previous reply was not valid: {reason}. Reply again with only the JSON."
            kwargs["messages"] = [*kwargs["messages"], {"role": "user", "content": correction}]
            continue
        if attempt:
            with _stats_lock:
                _stats["json_repaired"] += 1
        return out


# ── the connected model ──────────────────────────────────────────────────

def connected_model() -> Dict[str, str]:
    """{"provider", "model"} from Hermes' config; empty strings when none is set."""
    try:
        from hermes_cli.config import load_config_readonly as _load  # type: ignore
    except ImportError:  # older hermes
        try:
            from hermes_cli.config import load_config as _load  # type: ignore
        except ImportError:
            return {"provider": "", "model": ""}
    try:
        block = (_load() or {}).get("model")
    except Exception:
        return {"provider": "", "model": ""}
    if isinstance(block, dict):
        return {"provider": str(block.get("provider") or "").strip(),
                "model": str(block.get("default") or block.get("model") or "").strip()}
    return {"provider": "", "model": block.strip() if isinstance(block, str) else ""}


def model_ready() -> Optional[bool]:
    """Whether a model can answer, by the setup wizard's own judgement (a fresh
    Hermes config names a default model with no credential behind it). None =
    cannot tell; the call is then attempted."""
    try:
        try:
            from .parley_setup import chat_status
        except ImportError:  # flat-module import path (tests)
            from parley_setup import chat_status  # type: ignore
        chat, _needs = chat_status(False)
        return chat.get("status") == "ready"
    except Exception:
        return None


def _redact(text: str) -> str:
    try:
        from agent.redact import redact_sensitive_text  # type: ignore
        text = redact_sensitive_text(text, force=True)
    except Exception:
        pass
    return text[:_ERROR_MAX]


async def _call(kwargs: Dict[str, Any]) -> Any:
    if _caller is not None:
        return await _caller(**kwargs)
    from agent.auxiliary_client import async_call_llm  # type: ignore
    return await async_call_llm(**kwargs)


def _gate() -> asyncio.Semaphore:
    global _semaphore, _semaphore_loop
    loop = asyncio.get_running_loop()
    if _semaphore is None or _semaphore_loop is not loop:
        _semaphore = asyncio.Semaphore(_int_env("PARLEY_LLM_RELAY_CONCURRENCY", 2, 1))
        _semaphore_loop = loop
    return _semaphore


async def complete(body: Any) -> Dict[str, Any]:
    """One relayed completion. Raises RelayError; records the outcome either way."""
    kwargs = plan_call(body)
    schema = _json_schema(kwargs)
    model = connected_model()
    ready = await asyncio.get_running_loop().run_in_executor(None, _ready_probe)
    if ready is False:
        # Before the first model is connected there is nothing to call; this is
        # memory being idle, not failing — counted apart and not logged.
        with _stats_lock:
            _stats["calls_idle"] += 1
        raise RelayError(503, "no_model", "no model connected yet (Settings > Agent); memory is idle until one is")
    started = time.monotonic()
    try:
        async with asyncio.timeout(kwargs["timeout"]), _gate():
            fallback = model["model"] or "hermes"
            if schema is None:
                out = completion_to_dict(await _call(kwargs), fallback)
            else:
                out = await _structured_completion(kwargs, fallback, schema)
    except asyncio.TimeoutError:
        _record(False, "upstream timeout", model)
        raise RelayError(504, "upstream_timeout", "upstream completion timed out")
    except RelayError as e:
        _record(False, e.message, model)
        raise
    except Exception as e:  # the model or its route failed
        message = _redact(f"{e.__class__.__name__}: {e}")
        _record(False, message, model)
        logger.warning("[parley] llm relay call failed: %s", message)
        raise RelayError(502, "upstream_error", message)
    ms = int((time.monotonic() - started) * 1000)
    _record(True, None, model, ms)
    logger.info("[parley] llm relay: model=%s tools=%s format=%s tokens=%s %dms", out["model"],
                bool(kwargs["tools"]), ((kwargs["extra_body"] or {}).get("response_format") or {}).get("type", "-"),
                (out.get("usage") or {}).get("total_tokens", "?"), ms)
    return out


def _record(ok: bool, error: Optional[str], model: Dict[str, str], ms: Optional[int] = None) -> None:
    now = time.time()
    with _stats_lock:
        _stats["last_model"] = model.get("model") or None
        if ok:
            _stats["calls_ok"] += 1
            _stats["last_ok_at"] = now
            _stats["last_ms"] = ms
        else:
            _stats["calls_failed"] += 1
            _stats["last_error"] = error
            _stats["last_error_at"] = now


_MEMORY_DISTS = ("hindsight-client", "hindsight-embed")


def memory_client() -> Dict[str, Any]:
    """The memory provider's client packages as THIS process resolves them: the
    versions on the gateway's own sys.path (what an import loads), and where the
    client module was loaded from once the memory provider has imported it.
    The box's image pins them; its health check compares (distributions/hermes-box/README.md, Memory)."""
    out: Dict[str, Any] = {"python": sys.executable}
    try:
        from importlib import metadata
    except ImportError:  # pragma: no cover
        return out
    for dist in _MEMORY_DISTS:
        try:
            d = metadata.distribution(dist)
            out[dist] = d.version
            if dist == "hindsight-client":
                out["client_site"] = str(d.locate_file(""))   # which environment it resolves from
        except metadata.PackageNotFoundError:
            out[dist] = None
        except Exception:  # a broken dist-info must not break the status route
            out[dist] = None
    mod = sys.modules.get("hindsight_client")
    out["loaded_from"] = getattr(mod, "__file__", None) if mod is not None else None
    return out


def status() -> Dict[str, Any]:
    with _stats_lock:
        out = dict(_stats)
    out["connected"] = connected_model()
    out["ready"] = _ready_probe()
    out["enabled"] = enabled()
    out["memory_client"] = memory_client()
    return out


# ── HTTP ─────────────────────────────────────────────────────────────────

def _err(status_code: int, kind: str, message: str):
    from aiohttp import web
    return web.json_response({"error": {"type": kind, "message": message}}, status=status_code)


def _denied(ctx, request) -> bool:
    check = getattr(ctx, "check_http_auth", None) or getattr(ctx, "_check_http_auth", None)
    return not (check and check(request))  # fail closed: no checker, no relay


async def handle_models(ctx, request):
    from aiohttp import web
    if _denied(ctx, request):
        return _err(401, "authentication_error", "invalid token")
    model = connected_model()
    data = [{"id": model["model"], "object": "model", "owned_by": model["provider"] or "hermes"}] if model["model"] else []
    return web.json_response({"object": "list", "data": data})


async def handle_chat_completions(ctx, request):
    from aiohttp import web
    if _denied(ctx, request):
        return _err(401, "authentication_error", "invalid token")
    try:
        body = await request.json()
    except Exception:
        return _err(400, "invalid_request_error", "body is not valid JSON")
    try:
        return web.json_response(await complete(body))
    except RelayError as e:
        return _err(e.status, e.kind, e.message)


async def handle_status(ctx, request):
    from aiohttp import web
    if _denied(ctx, request):
        return _err(401, "authentication_error", "invalid token")
    return web.json_response(await asyncio.get_running_loop().run_in_executor(None, status))


def register_llm_routes(app, ctx) -> None:
    """No routes at all unless PARLEY_LLM_RELAY is on: an install that does not
    run a local helper exposes nothing new."""
    if not enabled():
        return
    app.router.add_get("/v1/llm/models", lambda r: handle_models(ctx, r))
    app.router.add_post("/v1/llm/chat/completions", lambda r: handle_chat_completions(ctx, r))
    app.router.add_get("/v1/llm/status", lambda r: handle_status(ctx, r))
    logger.info("[parley] llm relay on /v1/llm (memory and other local helpers)")
