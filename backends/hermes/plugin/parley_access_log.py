"""Logging hygiene for the plugin's HTTP server and the gateway's HTTP clients.

- ``PathOnlyAccessLogger``: aiohttp's default access line is the full request
  line (``%r`` = path + query). The OAuth callback the proxy forwards is
  ``GET /v1/health/oauth/callback/<server>?code=…&state=…``, so the default
  wrote every authorization code into the gateway log (found by the
  integrations e2e secret scan, 2026-12-25). This writes the RAW path (still
  percent-encoded, so ``%0a`` stays ``%0a``) without the query, with any
  remaining control character escaped.
- ``install_log_redaction()``: the MCP SDK's httpx logs every outbound request
  URL at INFO ("HTTP Request: POST https://…?api_key=…"); a filter on the
  httpx/httpcore loggers strips query strings and credentials from those lines.
"""
from __future__ import annotations

import logging

try:
    from aiohttp.abc import AbstractAccessLogger
except Exception:  # pragma: no cover — aiohttp stubbed (tests) or absent
    class AbstractAccessLogger:  # type: ignore[no-redef]
        def __init__(self, logger, log_format):
            self.logger, self.log_format = logger, log_format


def _printable(text: str) -> str:
    return "".join(c if 0x20 <= ord(c) < 0x7F else f"\\x{ord(c):02x}" for c in text)


class PathOnlyAccessLogger(AbstractAccessLogger):
    def log(self, request, response, time) -> None:  # noqa: A002 — aiohttp's signature
        try:
            path = str(getattr(request, "raw_path", "") or request.path).split("?", 1)[0]
            self.logger.info('%s "%s %s" %s %.3fs', request.remote, _printable(str(request.method)),
                             _printable(path)[:500], response.status, time)
        except Exception:
            pass


class _RedactFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            from . import parley_url_guard as guard
            msg = record.getMessage()
            clean = guard.redact(msg)
            if clean != msg:
                record.msg, record.args = clean, ()
        except Exception:
            pass
        return True


_installed = False


def install_log_redaction() -> None:
    global _installed
    if _installed:
        return
    _installed = True
    f = _RedactFilter()
    for name in ("httpx", "httpcore", "mcp.client", "aiohttp.client"):
        logging.getLogger(name).addFilter(f)
