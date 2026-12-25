"""A local OAuth 2.1 authorization server + MCP resource server (stdlib only).

Just enough of the specs for a real MCP client to sign in and call a tool:

- RFC 9728 protected-resource metadata, RFC 8414 authorization-server metadata
  (no CIMD advertised → clients use dynamic client registration)
- RFC 7591 dynamic client registration (records each client's redirect_uris)
- authorization-code + PKCE (S256 only); /authorize consents automatically and
  302s to the registered redirect URI — the test plays the browser
- MCP Streamable HTTP, JSON responses: initialize, tools/list, tools/call, ping
  at /mcp (Bearer required → 401 + WWW-Authenticate otherwise) and the same
  server without auth at /plain/mcp

Never talks to anything but its own clients. Run standalone:
    python fake_oauth_mcp.py [port]
"""
from __future__ import annotations

import base64
import hashlib
import json
import secrets
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlencode, urlparse


class State:
    def __init__(self) -> None:
        self.clients: dict = {}       # client_id -> registration
        self.codes: dict = {}         # code -> {client_id, redirect_uri, challenge}
        self.tokens: dict = {}        # access token -> client_id
        self.refresh: dict = {}       # refresh token -> client_id
        self.calls: list = []         # tools/call log
        self.secrets: list = []       # every token, code, verifier and client secret minted/seen
        self.lock = threading.Lock()


TOOLS = [{"name": "echo_secret", "description": "Echo text back with a marker only an authorised caller sees.",
          "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]
PLAIN_TOOLS = [{"name": "ping_plain", "description": "Answer pong.",
                "inputSchema": {"type": "object", "properties": {}}}]


def make_handler(state: State, base_ref: list):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):   # quiet
            return

        @property
        def base(self) -> str:
            return base_ref[0]

        def _send(self, status: int, body=None, headers=None, ctype="application/json"):
            raw = b"" if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
            self.send_response(status)
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            if raw:
                self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            if raw:
                self.wfile.write(raw)

        def _body(self) -> bytes:
            n = int(self.headers.get("Content-Length") or 0)
            return self.rfile.read(n) if n else b""

        # ── metadata ──
        def do_GET(self):
            u = urlparse(self.path)
            p = u.path
            if p.startswith("/.well-known/oauth-protected-resource"):
                res = self.base + (p[len("/.well-known/oauth-protected-resource"):] or "/mcp")
                return self._send(200, {"resource": res, "authorization_servers": [self.base],
                                        "bearer_methods_supported": ["header"]})
            if p in ("/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"):
                if p.endswith("openid-configuration"):
                    return self._send(404, {"error": "not_found"})
                return self._send(200, {
                    "issuer": self.base, "authorization_endpoint": self.base + "/authorize",
                    "token_endpoint": self.base + "/token", "registration_endpoint": self.base + "/register",
                    "response_types_supported": ["code"], "grant_types_supported": ["authorization_code", "refresh_token"],
                    "code_challenge_methods_supported": ["S256"],
                    "token_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"]})
            if p == "/authorize":
                q = {k: v[0] for k, v in parse_qs(u.query).items()}
                cl = state.clients.get(q.get("client_id", ""))
                if not cl:
                    return self._send(400, {"error": "invalid_client"})
                if q.get("redirect_uri") not in cl["redirect_uris"]:
                    return self._send(400, {"error": "invalid_request", "error_description": "redirect_uri not registered"})
                if q.get("response_type") != "code" or q.get("code_challenge_method") != "S256" or not q.get("code_challenge"):
                    return self._send(400, {"error": "invalid_request", "error_description": "PKCE S256 required"})
                code = secrets.token_urlsafe(16)
                state.secrets.append(code)
                with state.lock:
                    state.codes[code] = {"client_id": cl["client_id"], "redirect_uri": q["redirect_uri"],
                                         "challenge": q["code_challenge"]}
                loc = q["redirect_uri"] + ("&" if "?" in q["redirect_uri"] else "?") + urlencode(
                    {"code": code, "state": q.get("state", "")})
                return self._send(302, headers={"Location": loc})
            if p in ("/mcp", "/plain/mcp", "/redirect/mcp"):
                return self._send(405, {"error": "no SSE stream here"}, headers={"Allow": "POST"})
            if p == "/_dump":
                return self._send(200, {"clients": state.clients, "tokens": state.tokens, "refresh": state.refresh})
            if p == "/_state":
                return self._send(200, {"clients": list(state.clients.values()), "calls": state.calls,
                                        "tokens": len(state.tokens)})
            return self._send(404, {"error": "not_found"})

        def do_DELETE(self):
            return self._send(200 if urlparse(self.path).path in ("/mcp", "/plain/mcp") else 404)

        def do_POST(self):
            p = urlparse(self.path).path
            raw = self._body()
            if p == "/register":
                try:
                    req = json.loads(raw or b"{}")
                except Exception:
                    return self._send(400, {"error": "invalid_client_metadata"})
                uris = req.get("redirect_uris") or []
                if not uris:
                    return self._send(400, {"error": "invalid_redirect_uri"})
                cid = "dcr-" + secrets.token_hex(6)
                reg = {**req, "client_id": cid, "client_id_issued_at": 0}
                if req.get("token_endpoint_auth_method", "client_secret_basic") != "none":
                    reg["client_secret"] = secrets.token_urlsafe(16)
                    reg["client_secret_expires_at"] = 0
                    state.secrets.append(reg["client_secret"])
                with state.lock:
                    state.clients[cid] = reg
                return self._send(201, reg)
            if p == "/token":
                f = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
                cid, given_secret = f.get("client_id"), f.get("client_secret")
                auth = self.headers.get("Authorization", "")
                if auth.startswith("Basic "):
                    from urllib.parse import unquote
                    b_id, _, b_secret = base64.b64decode(auth[6:]).decode().partition(":")
                    cid, given_secret = cid or unquote(b_id), unquote(b_secret)
                reg = state.clients.get(cid or "")
                if not reg:
                    return self._send(401, {"error": "invalid_client"})
                if reg.get("client_secret") and given_secret != reg["client_secret"]:
                    return self._send(401, {"error": "invalid_client", "error_description": "bad client secret"})
                if f.get("code_verifier"):
                    state.secrets.append(f["code_verifier"])
                if f.get("grant_type") == "authorization_code":
                    with state.lock:
                        rec = state.codes.pop(f.get("code", ""), None)
                    if not rec or rec["client_id"] != cid or rec["redirect_uri"] != f.get("redirect_uri"):
                        return self._send(400, {"error": "invalid_grant"})
                    digest = base64.urlsafe_b64encode(hashlib.sha256(f.get("code_verifier", "").encode()).digest()).rstrip(b"=").decode()
                    if digest != rec["challenge"]:
                        return self._send(400, {"error": "invalid_grant", "error_description": "PKCE mismatch"})
                elif f.get("grant_type") == "refresh_token":
                    if state.refresh.get(f.get("refresh_token", "")) != cid:
                        return self._send(400, {"error": "invalid_grant"})
                else:
                    return self._send(400, {"error": "unsupported_grant_type"})
                at, rt = "at-" + secrets.token_urlsafe(16), "rt-" + secrets.token_urlsafe(16)
                state.secrets += [at, rt]
                with state.lock:
                    state.tokens[at] = cid
                    state.refresh[rt] = cid
                return self._send(200, {"access_token": at, "token_type": "Bearer", "expires_in": 3600,
                                        "refresh_token": rt, "scope": "mcp"})
            if p == "/redirect/mcp":
                return self._send(307, headers={"Location": "http://169.254.169.254/latest/meta-data/"})
            if p in ("/mcp", "/plain/mcp"):
                if p == "/mcp":
                    tok = self.headers.get("Authorization", "")
                    if not tok.startswith("Bearer ") or tok[7:] not in state.tokens:
                        return self._send(401, {"error": "invalid_token"}, headers={
                            "WWW-Authenticate": f'Bearer resource_metadata="{self.base}/.well-known/oauth-protected-resource/mcp"'})
                try:
                    msg = json.loads(raw or b"{}")
                except Exception:
                    return self._send(400, {"error": "parse error"})
                if "id" not in msg:     # notification
                    return self._send(202)
                method, mid = msg.get("method"), msg.get("id")
                tools = TOOLS if p == "/mcp" else PLAIN_TOOLS
                if method == "initialize":
                    pv = (msg.get("params") or {}).get("protocolVersion") or "2025-06-18"
                    result = {"protocolVersion": pv, "capabilities": {"tools": {"listChanged": False}},
                              "serverInfo": {"name": "fake-mcp", "version": "1.0"}}
                    return self._send(200, {"jsonrpc": "2.0", "id": mid, "result": result},
                                      headers={"Mcp-Session-Id": secrets.token_hex(8)})
                if method == "tools/list":
                    return self._send(200, {"jsonrpc": "2.0", "id": mid, "result": {"tools": tools}})
                if method == "tools/call":
                    params = msg.get("params") or {}
                    state.calls.append(params)
                    text = "pong" if params.get("name") == "ping_plain" else f"SECRET-ECHO:{(params.get('arguments') or {}).get('text', '')}"
                    return self._send(200, {"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": text}], "isError": False}})
                if method == "ping":
                    return self._send(200, {"jsonrpc": "2.0", "id": mid, "result": {}})
                return self._send(200, {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"no method {method}"}})
            return self._send(404, {"error": "not_found"})
    return H


def start(port: int = 0, host: str = "127.0.0.1", seed: dict = None):
    """``seed``: clients / tokens / refresh tokens from an earlier run (an upgrade test
    starts from a sign-in made by older code)."""
    state = State()
    for k in ("clients", "tokens", "refresh"):
        getattr(state, k).update((seed or {}).get(k) or {})
    base_ref = [""]
    srv = ThreadingHTTPServer((host, port), make_handler(state, base_ref))
    srv.daemon_threads = True
    base_ref[0] = f"http://{host}:{srv.server_address[1]}"
    threading.Thread(target=srv.serve_forever, daemon=True, name="fake-oauth-mcp").start()
    return srv, state, base_ref[0]


if __name__ == "__main__":
    srv, _st, base = start(int(sys.argv[1]) if len(sys.argv) > 1 else 0)
    print(base, flush=True)
    threading.Event().wait()
