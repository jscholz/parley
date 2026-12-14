"""Read and edit the agent's own text files from a Parley client.

    GET /v1/memory               the built-in memory files (MEMORY.md, USER.md)
    GET /v1/memory/{file_id}     one file: content + hash
    PUT /v1/memory/{file_id}     {content, base_hash} -> the saved file
    GET /v1/skills/file?name=    a skill's SKILL.md: content + hash + whether it may be edited
    PUT /v1/skills/file?name=    {content, base_hash} -> the saved file (the user's own skills only)

Where the files are is never derived from the request. Memory files are the
two fixed names under hermes' own ``tools.memory_tool.get_memory_dir()``; a
skill is the catalog row (hermes' ``tools.skills_tool`` scan, the one
``skill_view`` resolves against) whose name EQUALS the requested name, and
the path written is the path that row carries. A name that is not in the
catalog is a 404, whatever it looks like.

A skill may be edited only when it lives in the profile's own skills
directory and hermes did not put it there: bundled skills (synced from the
install, listed in ``.bundled_manifest``), hub installs (``.hub/lock.json``),
``skills.external_dirs`` / ``skills.create_dir`` and trusted-project skills
are read-only, and so is everything when that provenance cannot be read
(fail closed). Plugin-provided skills are not in the catalog at all.

Writes are compare-and-swap on the content hash (409 when the file changed
since it was read), atomic (temp file + rename onto the symlink's target, so
a symlinked file stays a symlink), keep one ``<name>.bak`` of what was
there, and are capped at ``MAX_BYTES``.
"""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import hashlib
import logging
import os
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)

MAX_BYTES = 256 * 1024

# (file id, file name, label, what it is) — hermes' built-in memory store, tools/memory_tool_store.py.
MEMORY_FILES = (
    ("memory", "MEMORY.md", "Agent notes", "What the agent has learned: facts, preferences and lessons it keeps between chats."),
    ("user", "USER.md", "About you", "The agent's profile of you."),
)
# hermes separates memory entries with this line (tools.memory_tool.ENTRY_DELIMITER).
ENTRY_DELIMITER = "\n§\n"

READ_ONLY_REASONS = {
    "bundled": "Ships with hermes and is replaced on update.",
    "hub": "Installed from the skills hub and is replaced on update.",
    "external": "Comes from a folder listed in skills.external_dirs.",
    "shared": "Lives in the shared skills.create_dir folder.",
    "project": "Belongs to a project checkout.",
    "unknown": "Could not tell where this skill came from, so it is read-only.",
    "outside": "Its file is a link to somewhere outside your skills folder.",
}


class FileError(Exception):
    """A refusal with the HTTP status it maps to."""

    def __init__(self, status: int, err_type: str, message: str, **extra: Any):
        super().__init__(message)
        self.status, self.err_type, self.message, self.extra = status, err_type, message, extra


# ── files ────────────────────────────────────────────────────────────────

def content_hash(data: Optional[bytes]) -> str:
    """sha256 of the file's bytes; a missing file hashes like an empty one."""
    return hashlib.sha256(data or b"").hexdigest()


def read_bytes(path: Path) -> Optional[bytes]:
    try:
        return Path(path).read_bytes()
    except FileNotFoundError:
        return None


def decode(data: Optional[bytes], name: str) -> str:
    try:
        return (data or b"").decode("utf-8")
    except UnicodeDecodeError:
        raise FileError(415, "not_text", f"{name} is not UTF-8 text and cannot be shown here.")


def _replace_atomically(target: Path, data: bytes, mode: int) -> None:
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), prefix=".parley_", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            if hasattr(os, "fchmod"):
                os.fchmod(fh.fileno(), mode)
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def write_text(path: Path, content: Any, base_hash: Any, *, lock=None, new_mode: int = 0o600) -> Dict[str, Any]:
    """Replace *path* with *content* if it still hashes to *base_hash*.

    The bytes go to the file the path resolves to (a symlink is followed, never replaced); the
    previous content is kept as ``<name>.bak`` beside *path*. Returns ``{hash, size, backup}``."""
    if not isinstance(content, str) or not isinstance(base_hash, str) or not base_hash:
        raise FileError(400, "invalid_request_error", "body must be {content: string, base_hash: string}")
    try:
        data = content.encode("utf-8")
    except UnicodeEncodeError:
        raise FileError(400, "invalid_request_error", "content is not valid text")
    if len(data) > MAX_BYTES:
        raise FileError(413, "too_large", f"That is {len(data) // 1024} KB; the limit is {MAX_BYTES // 1024} KB.")
    path = Path(path)
    target = Path(os.path.realpath(path))
    with (lock(path) if lock else contextlib.nullcontext()):
        current = read_bytes(target)
        if content_hash(current) != base_hash:
            raise FileError(409, "conflict", f"{path.name} changed elsewhere since you opened it. Reload to see the current version.",
                            hash=content_hash(current))
        backup = None
        if current != data:
            mode = new_mode
            if current is not None:
                mode = target.stat().st_mode & 0o777
                bak = path.with_name(path.name + ".bak")
                _replace_atomically(bak, current, mode)
                backup = bak.name
            target.parent.mkdir(parents=True, exist_ok=True)
            _replace_atomically(target, data, mode)
    return {"hash": content_hash(data), "size": len(data), "backup": backup}


def _mtime(path: Path) -> Optional[float]:
    try:
        return Path(path).stat().st_mtime
    except OSError:
        return None


def _display_path(path: Path) -> str:
    text, home = str(path), str(Path.home())
    return "~" + text[len(home):] if text == home or text.startswith(home + os.sep) else text


# ── memory ───────────────────────────────────────────────────────────────

def memory_dir() -> Path:
    """hermes' own answer for where the active profile's memory files live."""
    from tools.memory_tool import get_memory_dir  # type: ignore
    return Path(get_memory_dir())


def memory_limits() -> Dict[str, Optional[int]]:
    """The character budget hermes enforces per file (None when it cannot be read)."""
    try:
        from hermes_cli.config import load_config  # type: ignore
        from tools.memory_tool import get_builtin_memory_config  # type: ignore
        cfg = get_builtin_memory_config(load_config() or {})
        return {"memory": int(cfg.get("memory_char_limit", 2200)), "user": int(cfg.get("user_char_limit", 1375))}
    except Exception:
        logger.debug("[parley] memory limits unavailable", exc_info=True)
        return {"memory": None, "user": None}


def memory_lock(path: Path):
    """The lock hermes' memory tool holds across its own read-modify-write, so a save here and a
    memory write by the agent cannot interleave. Unlocked when hermes does not offer it."""
    try:
        from tools.memory_tool_store import MemoryStore  # type: ignore
        return MemoryStore._file_lock(Path(path))
    except Exception:
        logger.debug("[parley] memory lock unavailable", exc_info=True)
        return contextlib.nullcontext()


def char_count(text: str) -> int:
    """Characters as hermes counts them against the budget: the entries joined, padding dropped."""
    entries = [e for e in (part.strip() for part in text.split(ENTRY_DELIMITER)) if e]
    return len(ENTRY_DELIMITER.join(entries))


def _memory_spec(file_id: Any):
    for spec in MEMORY_FILES:
        if spec[0] == file_id:
            return spec
    raise FileError(404, "not_found", "no such memory file")


def _memory_view(spec, *, with_content: bool, limits=None) -> Dict[str, Any]:
    file_id, name, label, description = spec
    path = memory_dir() / name
    data = read_bytes(path)
    text = decode(data, name)
    view: Dict[str, Any] = {
        "object": "agent_file", "kind": "memory", "id": file_id, "name": name, "label": label, "description": description,
        "exists": data is not None, "editable": True, "size": len(data or b""), "modified_at": _mtime(path),
        "char_count": char_count(text), "char_limit": (limits if limits is not None else memory_limits()).get(file_id),
        "path": _display_path(path),
    }
    if with_content:
        view.update(content=text, hash=content_hash(data), max_bytes=MAX_BYTES)
    return view


def list_memory() -> List[Dict[str, Any]]:
    limits = memory_limits()
    return [_memory_view(spec, with_content=False, limits=limits) for spec in MEMORY_FILES]


def read_memory(file_id: Any) -> Dict[str, Any]:
    return _memory_view(_memory_spec(file_id), with_content=True)


def write_memory(file_id: Any, body: Any) -> Dict[str, Any]:
    spec = _memory_spec(file_id)
    body = body if isinstance(body, dict) else {}
    saved = write_text(memory_dir() / spec[1], body.get("content"), body.get("base_hash"), lock=memory_lock)
    return {**_memory_view(spec, with_content=True), "backup": saved["backup"]}


# ── skills ───────────────────────────────────────────────────────────────

def skill_index() -> List[Dict[str, Any]]:
    """Every loadable skill as hermes resolves it — ``name`` (what skill_view accepts), its
    SKILL.md ``path`` and ``root`` — plus ``source`` and ``editable``."""
    from agent.skill_utils import TIER_CREATE_DIR, TIER_EXTERNAL, TIER_LOCAL, TIER_PROJECT  # type: ignore
    from tools.skills_tool import _skill_catalog  # type: ignore
    try:
        from tools.skill_usage import _read_bundled_names, _read_hub_installed_names  # type: ignore
        managed = {"bundled": set(_read_bundled_names()), "hub": set(_read_hub_installed_names())}
    except Exception:
        logger.warning("[parley] skill provenance unavailable; every skill is read-only", exc_info=True)
        managed = None
    tiers = {TIER_PROJECT: "project", TIER_EXTERNAL: "external", TIER_CREATE_DIR: "shared"}
    rows = []
    for entry in _skill_catalog(skip_disabled=True):
        name = entry.get("load_name")
        if not name:
            continue
        declared, dir_name = str(entry.get("name") or ""), Path(entry["path"]).parent.name
        if entry.get("tier") != TIER_LOCAL:
            source = tiers.get(entry.get("tier"), "unknown")
        elif managed is None:
            source = "unknown"
        else:
            source = next((kind for kind in ("hub", "bundled") if managed[kind] & {declared, dir_name}), "user")
        rows.append({"name": str(name), "description": str(entry.get("description") or ""),
                     "category": str(entry.get("category") or ""), "path": Path(entry["path"]),
                     "root": Path(entry["root"]), "source": source})
    return [with_editable(row) for row in rows]


def with_editable(row: Dict[str, Any]) -> Dict[str, Any]:
    """Editable = the user's own skill whose file really is inside the skills folder it was found in."""
    source = row.get("source") or "unknown"
    reason = None if source == "user" else READ_ONLY_REASONS.get(source, READ_ONLY_REASONS["unknown"])
    if reason is None and not Path(os.path.realpath(row["path"])).is_relative_to(Path(os.path.realpath(row["root"]))):
        reason = READ_ONLY_REASONS["outside"]
    return {**row, "source": source, "editable": reason is None, "read_only_reason": reason}


def find_skill(name: Any) -> Dict[str, Any]:
    """The catalog row named exactly *name*. The request only ever selects a row; it is never
    turned into a path."""
    if not isinstance(name, str) or not name or len(name) > 512:
        raise FileError(400, "invalid_request_error", "name is required")
    for row in skill_index():
        if row["name"] == name:
            return row
    raise FileError(404, "not_found", f"no skill named {name!r}")


def _skill_view(row: Dict[str, Any]) -> Dict[str, Any]:
    path = Path(row["path"])
    data = read_bytes(path)
    if data is None:
        raise FileError(404, "not_found", f"{row['name']} has no SKILL.md")
    if len(data) > 4 * MAX_BYTES:
        raise FileError(413, "too_large", "This SKILL.md is too large to show here.")
    return {
        "object": "agent_file", "kind": "skill", "id": row["name"], "name": row["name"], "file": path.name,
        "category": row.get("category") or "", "source": row["source"], "editable": bool(row["editable"]),
        "read_only_reason": row.get("read_only_reason"), "content": decode(data, path.name), "hash": content_hash(data),
        "size": len(data), "modified_at": _mtime(path), "path": _display_path(path), "max_bytes": MAX_BYTES,
    }


def read_skill(name: Any) -> Dict[str, Any]:
    return _skill_view(find_skill(name))


def _declared_name(content: str) -> Optional[str]:
    try:
        from agent.skill_utils import parse_frontmatter  # type: ignore
        value = parse_frontmatter(content[:4000])[0].get("name")
        return value if isinstance(value, str) else None
    except Exception:
        return None


def validate_skill(content: str, before: str) -> Optional[str]:
    """Why hermes would no longer load this SKILL.md, or None. Uses hermes' own check (the one
    skill_manage applies) and refuses a rename, which would orphan the skill's name everywhere."""
    try:
        from tools.skill_manager_tool import _validate_frontmatter  # type: ignore
        if problem := _validate_frontmatter(content):
            return problem
    except ImportError:
        logger.debug("[parley] skill frontmatter check unavailable", exc_info=True)
    old, new = _declared_name(before), _declared_name(content)
    if old and new != old:
        return f"The frontmatter name must stay {old!r}; renaming a skill is not supported here."
    return None


def write_skill(name: Any, body: Any) -> Dict[str, Any]:
    row = find_skill(name)
    if not row["editable"]:
        raise FileError(403, "read_only", f"{row['name']} is read-only. {row.get('read_only_reason') or ''}".strip())
    body = body if isinstance(body, dict) else {}
    content = body.get("content")
    if isinstance(content, str):
        if problem := validate_skill(content, decode(read_bytes(row["path"]), "SKILL.md")):
            raise FileError(422, "invalid_skill", problem)
    saved = write_text(row["path"], content, body.get("base_hash"), new_mode=0o644)
    try:
        from tools.skills_tool import clear_skills_cache  # type: ignore
        clear_skills_cache()
    except Exception:
        logger.debug("[parley] skills cache not cleared", exc_info=True)
    return {**_skill_view(row), "backup": saved["backup"]}


# ── aiohttp handlers ─────────────────────────────────────────────────────

def _unauthorized(ctx, request) -> bool:
    check = getattr(ctx, "check_http_auth", None) or getattr(ctx, "_check_http_auth", None)
    return bool(check) and not check(request)


async def _respond(ctx, request, fn, *args, body: bool = False):
    from aiohttp import web
    if _unauthorized(ctx, request):
        return web.Response(status=401, text="invalid token")
    try:
        if body:
            try:
                args = (*args, await request.json())
            except Exception:
                raise FileError(400, "invalid_request_error", "body must be JSON")
        context = contextvars.copy_context()
        payload = await asyncio.get_running_loop().run_in_executor(None, context.run, fn, *args)
    except FileError as err:
        return web.json_response({"error": {"type": err.err_type, "message": err.message}, **err.extra}, status=err.status)
    except Exception as err:
        logger.exception("[parley] agent file request failed")
        return web.json_response({"error": {"type": "server_error", "message": str(err)[:300]}}, status=500)
    return web.json_response(payload)


async def handle_memory_list(ctx, request):
    return await _respond(ctx, request, lambda: {"object": "list", "data": list_memory()})


async def handle_memory_read(ctx, request):
    return await _respond(ctx, request, read_memory, request.match_info.get("file_id"))


async def handle_memory_write(ctx, request):
    return await _respond(ctx, request, write_memory, request.match_info.get("file_id"), body=True)


async def handle_skill_read(ctx, request):
    return await _respond(ctx, request, read_skill, request.query.get("name"))


async def handle_skill_write(ctx, request):
    return await _respond(ctx, request, write_skill, request.query.get("name"), body=True)


def register_agent_file_routes(app, ctx) -> None:
    app.router.add_get("/v1/memory", lambda r: handle_memory_list(ctx, r))
    app.router.add_get("/v1/memory/{file_id}", lambda r: handle_memory_read(ctx, r))
    app.router.add_put("/v1/memory/{file_id}", lambda r: handle_memory_write(ctx, r))
    app.router.add_get("/v1/skills/file", lambda r: handle_skill_read(ctx, r))
    app.router.add_put("/v1/skills/file", lambda r: handle_skill_write(ctx, r))
