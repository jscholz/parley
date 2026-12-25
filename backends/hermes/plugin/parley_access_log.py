"""Access log for the plugin's HTTP server without query strings.

aiohttp's default access line is the full request line (``%r`` =
``path_qs``). The OAuth callback the proxy forwards is
``GET /v1/health/oauth/callback/<server>?code=…&state=…``, so the default
wrote every authorization code into the gateway log (found by the
integrations e2e secret scan, 2026-12-25). This logger writes the path only.
"""
from __future__ import annotations

from aiohttp.abc import AbstractAccessLogger


class PathOnlyAccessLogger(AbstractAccessLogger):
    def log(self, request, response, time) -> None:  # noqa: A002 — aiohttp's signature
        try:
            self.logger.info('%s "%s %s" %s %.3fs', request.remote, request.method, request.path, response.status, time)
        except Exception:
            pass
