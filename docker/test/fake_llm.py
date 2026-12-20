"""A stand-in OpenAI-compatible model for testing the box without a real one.

Connect it as the agent's model ("own server" in the setup wizard, base URL
http://127.0.0.1:<port>/v1, model stub-model) to exercise the memory path end
to end with no account: Hindsight -> Parley's LLM relay -> Hermes' auxiliary
client -> this server.

It answers like a cooperative model:
  * a request carrying a JSON schema in its prompt (Hindsight's extraction and
    consolidation calls) gets JSON that fits that schema; for fact extraction
    one fact per sentence of the conversation;
  * a request with tools gets one tool call (a recall-like tool first, then a
    done/answer-like tool once a tool result is in the conversation);
  * anything else gets "ok".

Every request is logged as one JSON line (response_format type, tools, model,
max_tokens) to the file named by FAKE_LLM_LOG, so a test can check what
actually arrived.

  python3 fake_llm.py --port 8799
"""
from __future__ import annotations

import argparse
import json
import os
import re
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = os.environ.get("FAKE_LLM_LOG", "/tmp/fake-llm.jsonl")
_SCHEMA_RE = re.compile(r"matching this schema:\s*(\{.*\})\s*$", re.S)


def _text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(p.get("text", "") for p in content if isinstance(p, dict))
    return ""


def _resolve(node, defs):
    while isinstance(node, dict) and "$ref" in node:
        node = defs.get(node["$ref"].split("/")[-1], {})
    if isinstance(node, dict) and "anyOf" in node:
        options = [o for o in node["anyOf"] if o.get("type") != "null"]
        node = _resolve(options[0], defs) if options else {"type": "null"}
    return node


def instance(node, defs, depth=0):
    """A minimal value that validates against a (pydantic-made) JSON schema."""
    node = _resolve(node, defs)
    if depth > 6 or not isinstance(node, dict):
        return None
    if "enum" in node:
        return node["enum"][0]
    if "const" in node:
        return node["const"]
    t = node.get("type")
    if t == "object" or "properties" in node:
        props = node.get("properties", {})
        return {k: instance(props[k], defs, depth + 1) for k in node.get("required", []) if k in props}
    if t == "array":
        return []
    if t == "string":
        return "N/A"
    if t in ("integer", "number"):
        return 0
    if t == "boolean":
        return False
    return None


def answer_json(system: str, user: str) -> str:
    m = _SCHEMA_RE.search(system)
    schema = json.loads(m.group(1)) if m else {}
    defs = schema.get("$defs", {})
    out = instance(schema, defs) or {}
    if "facts" in (schema.get("properties") or {}):
        fact_schema = _resolve(schema["properties"]["facts"].get("items", {}), defs)
        facts = []
        convo = re.sub(r"\s+", " ", user)
        for sentence in re.findall(r"[^.!?\n]{12,}[.!?]", convo)[:8]:
            f = instance(fact_schema, defs) or {}
            for key in ("what", "fact", "text"):
                if key in (fact_schema.get("properties") or {}):
                    f[key] = sentence.strip()
            if "fact_type" in f:
                f["fact_type"] = "world"
            facts.append(f)
        out["facts"] = facts
    return json.dumps(out)


def answer_tools(messages, tools):
    names = [t.get("function", {}).get("name", "") for t in tools]
    had_result = any(m.get("role") == "tool" for m in messages)
    pick = None
    if had_result:
        pick = next((n for n in names if re.search(r"done|answer|final", n)), None)
    if pick is None and not had_result:
        pick = next((n for n in names if "recall" in n or "search" in n), names[0] if names else None)
    if pick is None:
        return None
    spec = next(t["function"] for t in tools if t.get("function", {}).get("name") == pick)
    args = instance(spec.get("parameters", {}), spec.get("parameters", {}).get("$defs", {})) or {}
    last_user = next((_text(m.get("content")) for m in reversed(messages) if m.get("role") == "user"), "")
    for key in ("query", "answer", "text"):
        if key in args or key in (spec.get("parameters", {}).get("properties") or {}):
            args[key] = last_user[:200] if key == "query" else "stub answer"
    return [{"id": "call_" + uuid.uuid4().hex[:8], "type": "function",
             "function": {"name": pick, "arguments": json.dumps(args)}}]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path.rstrip("/").endswith("/models"):
            return self._send(200, {"object": "list", "data": [{"id": "stub-model", "object": "model", "owned_by": "test"}]})
        self._send(404, {"error": {"message": "not found"}})

    def do_POST(self):
        if not self.path.rstrip("/").endswith("/chat/completions"):
            return self._send(404, {"error": {"message": "not found"}})
        req = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        messages = req.get("messages") or []
        system = " ".join(_text(m.get("content")) for m in messages if m.get("role") in ("system", "developer"))
        user = " ".join(_text(m.get("content")) for m in messages if m.get("role") == "user")
        rf = req.get("response_format") or {}
        tools = req.get("tools") or []
        with open(LOG, "a") as f:
            f.write(json.dumps({"t": time.time(), "model": req.get("model"), "response_format": rf.get("type"),
                                "tools": len(tools), "max_tokens": req.get("max_tokens") or req.get("max_completion_tokens"),
                                "schema_in_prompt": bool(_SCHEMA_RE.search(system)), "chars": len(system) + len(user)}) + "\n")
        message = {"role": "assistant", "content": "ok"}
        calls = answer_tools(messages, tools) if tools else None
        if calls:
            message = {"role": "assistant", "content": None, "tool_calls": calls}
        elif rf or _SCHEMA_RE.search(system):
            message["content"] = answer_json(system, user)
        finish = "tool_calls" if calls else "stop"
        usage = {"prompt_tokens": len(system + user) // 4, "completion_tokens": 20, "total_tokens": len(system + user) // 4 + 20}
        cid, model = "chatcmpl-" + uuid.uuid4().hex[:12], req.get("model") or "stub-model"
        if req.get("stream"):
            return self._stream(cid, model, message, finish, usage)
        self._send(200, {"id": cid, "object": "chat.completion", "created": int(time.time()), "model": model,
                         "choices": [{"index": 0, "message": message, "finish_reason": finish}], "usage": usage})

    def _stream(self, cid, model, message, finish, usage):
        """The same answer as server-sent events (the agent's own turns stream)."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        delta = {"role": "assistant"}
        if message.get("tool_calls"):
            delta["tool_calls"] = [dict(c, index=i) for i, c in enumerate(message["tool_calls"])]
        else:
            delta["content"] = message.get("content") or ""
        base = {"id": cid, "object": "chat.completion.chunk", "created": int(time.time()), "model": model}
        for chunk in ({**base, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                      {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}], "usage": usage}):
            self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8799)
    a = ap.parse_args()
    ThreadingHTTPServer(("127.0.0.1", a.port), Handler).serve_forever()
