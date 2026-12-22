"""Scheduled result wire format and legacy delivery decoder."""
from __future__ import annotations

import json
import re
from typing import Any, Dict, Optional

_CRON_HEADER_RE = re.compile(
    r"^Cronjob Response:\s*(.+?)\s*\n"
    r"\(job_id:\s*([^)]+)\)\s*\n"
    r"-+\s*\n+"
    r"([\s\S]*?)"
    r"(?:\n+To stop or manage this job[^\n]*\.?\s*)?$"
)


def parse_job(raw: str) -> Optional[Dict[str, str]]:
    """Decode Hermes scheduler deliveries and legacy history once at the boundary."""
    m = _CRON_HEADER_RE.match(raw) if isinstance(raw, str) else None
    if not m:
        return None
    return {
        "task_name": m.group(1).strip(),
        "job_id": m.group(2).strip(),
        "body": m.group(3).strip(),
    }


def attach_job(item: Dict[str, Any], stored: Optional[str]) -> None:
    if item.get("kind") == "cron":
        job = json.loads(stored) if stored else parse_job(item.get("content") or item.get("body") or "")
        if job:
            item["job"] = job
