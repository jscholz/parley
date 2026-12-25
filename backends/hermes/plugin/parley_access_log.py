"""Logging hygiene for the plugin's HTTP server and the gateway's HTTP clients.

- ``PathOnlyAccessLogger``: aiohttp's default access line is the full request
  line (``%r`` = path + query). The OAuth callback the proxy forwards is
  ``GET /v1/health/oauth/callback/<server>?code=…&state=…``, so the default
  wrote every authorization code into the gateway log (found by the
  integrations e2e secret scan, 2026-12-25). This writes the RAW path (still
  percent-encoded, so ``%0a`` stays ``%0a``) without the query, with any
  remaining control character escaped.
- ``install_log_redaction()``: the MCP SDK's httpx logs every outbound request
  URL at INFO ("HTTP Request: POST https://…?api_key=…"); records from the
  httpx / httpcore / mcp.client / aiohttp.client loggers AND their children are
  cleaned of query strings and credentials where they are created.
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


_PREFIXES = ("httpx", "httpcore", "mcp.client", "aiohttp.client")
_installed = False


def _covered(name: str) -> bool:
    return any(name == p or name.startswith(p + ".") for p in _PREFIXES)


def install_log_redaction() -> None:
    """Redact credentials in every record from the HTTP-client loggers and their
    children (``httpcore.http11``, ``mcp.client.streamable_http`` …). A logger
    filter would only see records emitted by that exact logger, so this wraps
    the record factory: the message is cleaned where the record is created,
    whichever handler later writes it."""
    global _installed
    if _installed:
        return
    _installed = True
    previous = logging.getLogRecordFactory()

    def factory(*args, **kwargs):
        record = previous(*args, **kwargs)
        try:
            if _covered(record.name):
                from . import parley_url_guard as guard
                msg = record.getMessage()
                clean = guard.redact(msg)
                if clean != msg:
                    record.msg, record.args = clean, ()
        except Exception:
            pass
        return record
    logging.setLogRecordFactory(factory)
