"""Durable copies of what the USER attached to a message, so the
transcript can show (and the user can download) them after any rebuild.

Field 2026-10-11: three images uploaded with a message were visible in
the live bubble only. History rows carry text, the agent's copies live in
/tmp (mode 600, swept), so the first transcript rebuild — here a
memory-context injection — dropped them: "where did they go?".

Layout (per data home, i.e. per tenant):
    <PARLEY_HOME or ~/.parley>/uploads/<user_message_id>/<idx>-<safe name>
Index: parley.db ``msg_attachments`` (one row per file). The items read
path joins them onto user rows as
    attachments: [{idx, fileName, mimeType, size, url}]
with ``url = /api/parley/uploads/<user_message_id>/<idx>`` — served by the
proxy straight from the same directory (its media lane refuses dotfile
paths like ~/.parley on purpose; this lane is scoped to that one dir).

Best-effort everywhere: a failure to persist never fails the turn.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from .parley_env import env_get

logger = logging.getLogger("hermes_plugins.parley.uploads")

_UMSG_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,120}$")
_MAX_BYTES = int(env_get("PARLEY_UPLOAD_KEEP_MAX_MB", "") or "50") * 1024 * 1024


def uploads_root() -> Path:
    home = (env_get("PARLEY_HOME") or os.environ.get("PARLEY_HOME") or "").strip()
    base = Path(home).expanduser() if home else Path.home() / ".parley"
    return base / "uploads"


def safe_name(name: Optional[str], fallback: str = "file") -> str:
    base = os.path.basename(str(name or "")).strip() or fallback
    base = re.sub(r"[^A-Za-z0-9._ -]+", "_", base)[:120]
    return base or fallback


def url_for(user_message_id: str, idx: int) -> str:
    return f"/api/parley/uploads/{user_message_id}/{idx}"


def thumb_url_for(user_message_id: str, idx: int) -> str:
    return f"/api/parley/uploads/{user_message_id}/{idx}/thumb"


# Image types browsers (Chrome, Firefox, non-Apple) cannot show inline. The
# model sees them fine (hermes image_routing re-encodes via Pillow), so the
# chat renders a JPEG thumbnail written at upload time instead of a broken
# image (field 2026-10-27: "I don't get thumbnails for HEIC images").
THUMB_MIMES = frozenset({"image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence", "image/tiff", "image/bmp"})
THUMB_EXTS = frozenset({"heic", "heif", "hif", "tif", "tiff", "bmp"})
THUMB_MAX_PX = 1280


def needs_thumbnail(mime: Optional[str], file_name: Optional[str]) -> bool:
    m = (mime or "").split(";", 1)[0].strip().lower()
    if m in THUMB_MIMES:
        return True
    ext = (file_name or "").rsplit(".", 1)[-1].lower() if "." in (file_name or "") else ""
    return ext in THUMB_EXTS


def thumb_path_for(dest: Path) -> Path:
    """``<dir>/<idx>-thumb.jpg`` next to ``<dir>/<idx>-<name>``."""
    idx = dest.name.split("-", 1)[0]
    return dest.parent / f"{idx}-thumb.jpg"


def write_thumbnail(dest: Path) -> Optional[Path]:
    """Decode with Pillow (+ pillow_heif for HEIC/HEIF) and write a bounded
    JPEG. None when the decoder is missing or the file is not an image —
    the chat then falls back to a file chip, never a broken image."""
    out = thumb_path_for(dest)
    try:
        from PIL import Image, ImageOps  # type: ignore
        try:
            import pillow_heif  # type: ignore
            pillow_heif.register_heif_opener()
        except Exception:
            pass
        with Image.open(dest) as im:
            im = ImageOps.exif_transpose(im)
            im.thumbnail((THUMB_MAX_PX, THUMB_MAX_PX))
            if im.mode not in ("RGB", "L"):
                im = im.convert("RGB")
            tmp = out.with_suffix(".tmp")
            im.save(tmp, "JPEG", quality=82, optimize=True)
            os.replace(tmp, out)
        try:
            os.chmod(out, 0o600)
        except OSError:
            pass
        return out
    except Exception as exc:
        logger.info("[parley] no thumbnail for %s: %s", dest.name, exc)
        return None


def persist_user_attachment(
    parley_db: Any,
    user_message_id: str,
    idx: int,
    *,
    file_name: Optional[str],
    mime: str,
    payload: Optional[bytes] = None,
    source_path: Optional[Path] = None,
) -> Optional[Dict[str, Any]]:
    """Write a durable copy and index it. Returns the index row or None."""
    if not user_message_id or not _UMSG_RE.match(user_message_id):
        return None
    try:
        size = len(payload) if payload is not None else (source_path.stat().st_size if source_path else 0)
        if size > _MAX_BYTES:
            logger.info("[parley] not keeping %s (%d B > cap)", file_name, size)
            return None
        name = safe_name(file_name, f"attachment-{idx}")
        d = uploads_root() / user_message_id
        d.mkdir(parents=True, exist_ok=True)
        dest = d / f"{idx}-{name}"
        if payload is not None:
            dest.write_bytes(payload)
        elif source_path is not None:
            shutil.copyfile(source_path, dest)
        else:
            return None
        try:
            os.chmod(dest, 0o600)
        except OSError:
            pass
        if needs_thumbnail(mime, name):
            write_thumbnail(dest)
        row = {"user_message_id": user_message_id, "idx": idx, "file_name": name,
               "mime": mime or "application/octet-stream", "size": size, "path": str(dest),
               "created_at": time.time()}
        if parley_db is not None:
            parley_db.exec(
                "INSERT OR REPLACE INTO msg_attachments (user_message_id, idx, file_name, mime, size, path, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (row["user_message_id"], row["idx"], row["file_name"], row["mime"], row["size"], row["path"], row["created_at"]),
            )
        return row
    except Exception:
        logger.exception("[parley] persisting user attachment %s/%s failed", user_message_id, idx)
        return None


def attachments_for(parley_db: Any, user_message_ids: Iterable[str]) -> Dict[str, List[Dict[str, Any]]]:
    ids = sorted({str(i) for i in user_message_ids if i})
    out: Dict[str, List[Dict[str, Any]]] = {}
    if parley_db is None or not ids:
        return out
    try:
        for i in range(0, len(ids), 400):
            chunk = ids[i:i + 400]
            rows = parley_db.fetchall(
                f"SELECT user_message_id, idx, file_name, mime, size, path FROM msg_attachments "
                f"WHERE user_message_id IN ({','.join('?' for _ in chunk)}) ORDER BY user_message_id, idx",
                chunk,
            )
            for r in rows:
                umsg = str(r[0]); idx = int(r[1])
                row = {
                    "idx": idx, "fileName": r[2], "mimeType": r[3], "size": int(r[4] or 0),
                    "url": url_for(umsg, idx),
                }
                # The storage sweep (proxy storage.ts) deletes aged files and
                # leaves `<file>.purged` behind; the index row stays so the
                # chat can still say a file WAS sent (2026-10-24).
                path = r[5] if len(r) > 5 else None
                if path and not os.path.exists(path):
                    row["purged"] = True
                elif path and thumb_path_for(Path(path)).exists():
                    row["thumbUrl"] = thumb_url_for(umsg, idx)
                out.setdefault(umsg, []).append(row)
    except Exception as exc:
        logger.debug("[parley] attachments_for failed: %s", exc)
    return out


# A served user row whose parley_id isn't the send's umsg id (hermes stored
# the turn under a second state row — "legacy:<id>" — e.g. after image
# routing expanded it; field 2026-10-15, a 94-page PDF upload lost its chip)
# is matched to the umsg send of the same chat within this many seconds.
_NEARBY_SEND_S = 120.0


def _nearby_send_attachments(parley_db: Any, chat_id: str, created_at: float, taken: set) -> Optional[List[Dict[str, Any]]]:
    bare = chat_id.split(":", 1)[1] if chat_id.startswith("parley:") else chat_id
    rows = parley_db.fetchall(
        "SELECT l.id AS umsg, ABS(l.created_at - ?) AS gap FROM msg_links l "
        "WHERE l.chat_id IN (?, ?) AND l.role = 'user' AND l.id LIKE 'umsg_%' "
        "AND ABS(l.created_at - ?) <= ? "
        "AND EXISTS (SELECT 1 FROM msg_attachments a WHERE a.user_message_id = l.id) "
        "ORDER BY gap ASC LIMIT 3",
        (created_at, bare, chat_id, created_at, _NEARBY_SEND_S),
    )
    for r in rows:
        umsg = str(r[0])
        if umsg in taken:
            continue
        found = attachments_for(parley_db, [umsg]).get(umsg)
        if found:
            taken.add(umsg)
            return found
    return None


# hermes keeps a turn's recalled-memory block INSIDE the stored user row
# when the turn is multimodal (an image/PDF attached): the injected text
# part is durable for prompt-cache parity (hermes #71998). hermes strips it
# on replay; the transcript read must too, or the bubble shows a 20k-char
# "<memory-context>" dump instead of the user's words (field 2026-10-20,
# a CAP photo upload; also 10-11 and 10-15 — every leak was an upload).
_MEMORY_CONTEXT_RE = re.compile(r"\s*<\s*memory-context\s*>[\s\S]*?</\s*memory-context\s*>\s*", re.IGNORECASE)


def strip_memory_context(text: str) -> str:
    if not isinstance(text, str) or "memory-context" not in text:
        return text
    return _MEMORY_CONTEXT_RE.sub("\n\n", text).strip()


# hermes' cron delivery mirror: "[Cron delivery: <job>]\n<output>", written
# into the chat's history as a USER-role turn so the agent has the output as
# context (cron/scheduler_delivery.py; user role because an assistant-role
# insert breaks strict alternation on some providers). It is the agent's
# copy, not something the user said; Parley displays the same delivery as
# its cron card. So it is not shown as a user bubble.
_CRON_MIRROR = re.compile(r"^\[Cron delivery: [^\]\n]+\]\n")


def is_cron_mirror(item: Dict[str, Any]) -> bool:
    return item.get("role") == "user" and isinstance(item.get("content"), str) and bool(_CRON_MIRROR.match(item["content"]))


def clean_user_rows(items: List[Dict[str, Any]]) -> None:
    """Mutates `items`: user rows lose hermes' injected memory block; hermes'
    cron delivery mirrors (the agent's context copy) are not shown."""
    items[:] = [it for it in items if not is_cron_mirror(it)]
    for it in items:
        if it.get("role") == "user" and isinstance(it.get("content"), str):
            it["content"] = strip_memory_context(it["content"])


def attach_user_attachments(parley_db: Any, items: List[Dict[str, Any]], chat_id: Optional[str] = None) -> None:
    """Mutates `items`: user rows with a parley_id gain `attachments` when any
    exist. With `chat_id`, a user row whose parley_id is not a umsg send
    (a second stored copy of the turn) borrows the attachments of the
    nearest umsg send in the same chat, once per send."""
    try:
        ids = [it.get("parley_id") for it in items if it.get("role") == "user" and it.get("parley_id")]
        by = attachments_for(parley_db, ids) if ids else {}
        taken: set = set()
        for it in items:
            a = by.get(str(it.get("parley_id") or ""))
            if a:
                it["attachments"] = a
                taken.add(str(it.get("parley_id")))
        if not chat_id:
            return
        for it in items:
            if it.get("role") != "user" or it.get("attachments"):
                continue
            pid = str(it.get("parley_id") or "")
            if pid.startswith("umsg_"):
                continue
            ts = it.get("created_at")
            if not isinstance(ts, (int, float)) or ts <= 0:
                continue
            a = _nearby_send_attachments(parley_db, chat_id, float(ts), taken)
            if a:
                it["attachments"] = a
    except Exception as exc:
        logger.debug("[parley] attach_user_attachments failed: %s", exc)


def attachment_meta(raw_attachments: Any, user_message_id: str) -> List[Dict[str, Any]]:
    """What OTHER devices need to know about this send's files, computed
    from the request before the turn runs (2026-10-24, field: "I uploaded
    a PDF from the CAP and looked at it from my desktop, and I didn't
    see any evidence that the PDF was attached"). The cross-device
    ``user_message`` broadcast carried only the text; the durable copies
    exist (persist_user_attachment) but a device that rendered the
    bubble from the broadcast never learned of them.

    Shape mirrors ``attachments_for`` rows — ``{idx, fileName, mimeType,
    size, url}`` — with the url the durable copy WILL have: the index
    follows the attachment order exactly as ``_materialize_attachments``
    assigns it (one ``_keep`` per entry, in order)."""
    out: List[Dict[str, Any]] = []
    if not isinstance(raw_attachments, list) or not user_message_id:
        return out
    idx = 0
    for a in raw_attachments:
        if not isinstance(a, dict):
            continue
        name = a.get("fileName") or ""
        mime = a.get("mimeType") or ""
        content = a.get("content")
        size: Optional[int] = None
        if isinstance(content, str) and "," in content:
            b64 = content.split(",", 1)[1]
            size = max(0, (len(b64) * 3) // 4 - b64[-2:].count("="))
        elif isinstance(a.get("size"), (int, float)):
            size = int(a["size"])
        if not name and not mime and content is None and not (a.get("uploadId") or a.get("upload_id")):
            continue
        meta = {
            "idx": idx,
            "fileName": safe_name(name, f"attachment-{idx}"),
            "mimeType": mime or "application/octet-stream",
            "size": size,
            "url": f"/api/parley/uploads/{user_message_id}/{idx}",
        }
        # The durable copy's thumbnail is written as the turn is
        # materialised; other devices get the url now and fall back to a
        # chip if it never appears.
        if needs_thumbnail(mime, name):
            meta["thumbUrl"] = thumb_url_for(user_message_id, idx)
        out.append(meta)
        idx += 1
    return out
