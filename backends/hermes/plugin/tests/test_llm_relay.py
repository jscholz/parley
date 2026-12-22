"""/v1/llm/* — OpenAI-compatible relay to the agent's model (the box's memory server uses it)."""
from __future__ import annotations

import asyncio
import json
import sys
from types import SimpleNamespace

import pytest

from .. import parley_route_llm as rl


def _run(c):
    return asyncio.new_event_loop().run_until_complete(c)


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    rl._reset_stats()
    monkeypatch.setattr(rl, "_caller", None)
    monkeypatch.setattr(rl, "_ready_probe", lambda: True)
    monkeypatch.setattr(rl, "connected_model", lambda: {"provider": "custom", "model": "stub-model"})
    for k in ("PARLEY_LLM_RELAY_MAX_TOKENS", "PARLEY_LLM_RELAY_REASONING_EFFORT", "PARLEY_LLM_RELAY"):
        monkeypatch.delenv(k, raising=False)
    yield
    rl._reset_stats()


def test_plan_passes_response_format_tools_and_caps_tokens():
    kw = rl.plan_call({
        "model": "anything", "messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u json"}],
        "response_format": {"type": "json_object"}, "max_completion_tokens": 64000, "temperature": 0.1,
        "tools": [{"type": "function", "function": {"name": "f", "parameters": {}}}], "tool_choice": "required",
    })
    assert kw["task"] is None  # the main model, whatever the caller names
    assert kw["extra_body"] == {"response_format": {"type": "json_object"}, "tool_choice": "required"}
    assert kw["max_tokens"] == 16384 and kw["temperature"] == 0.1 and kw["tools"][0]["function"]["name"] == "f"
    assert kw["reasoning_config"] == {"enabled": True, "effort": "low"}


def test_plan_reasoning_and_auto_tool_choice(monkeypatch):
    kw = rl.plan_call({"messages": [{"role": "user", "content": "x"}], "reasoning_effort": "none",
                       "tools": [{"type": "function", "function": {"name": "f"}}], "tool_choice": "auto"})
    assert kw["reasoning_config"] == {"enabled": False} and kw["extra_body"] is None and kw["max_tokens"] is None
    monkeypatch.setenv("PARLEY_LLM_RELAY_REASONING_EFFORT", "")
    assert rl.plan_call({"messages": [{"role": "user", "content": "x"}]})["reasoning_config"] is None


@pytest.mark.parametrize("body,match", [
    ([], "JSON object"), ({"messages": []}, "non-empty"), ({"messages": ["x"]}, "non-empty"),
    ({"messages": [{"role": "user", "content": "x"}], "stream": True}, "stream"),
    ({"messages": [{"role": "user", "content": "x"}], "max_tokens": "lots"}, "integer"),
])
def test_plan_rejects_bad_bodies(body, match):
    with pytest.raises(rl.RelayError, match=match) as e:
        rl.plan_call(body)
    assert e.value.status == 400


def test_completion_from_namespace_with_tool_calls():
    resp = SimpleNamespace(id="r1", created=5, model="gpt-x", usage=SimpleNamespace(prompt_tokens=3, completion_tokens=4, total_tokens=7),
                           choices=[SimpleNamespace(finish_reason=None, message=SimpleNamespace(
                               content=None, tool_calls=[SimpleNamespace(id="c1", function=SimpleNamespace(name="recall", arguments={"q": 1}))]))])
    d = rl.completion_to_dict(resp, "fallback")
    assert d["model"] == "gpt-x" and d["usage"]["total_tokens"] == 7
    msg = d["choices"][0]["message"]
    assert msg["content"] is None and d["choices"][0]["finish_reason"] == "tool_calls"
    assert msg["tool_calls"] == [{"id": "c1", "type": "function", "function": {"name": "recall", "arguments": '{"q": 1}'}}]


def test_completion_from_dict_with_part_list():
    d = rl.completion_to_dict({"choices": [{"message": {"content": [{"type": "text", "text": '{"a"'}, {"type": "text", "text": ": 1}"}]},
                                            "finish_reason": "stop"}]}, "fallback")
    assert d["model"] == "fallback" and d["choices"][0]["message"]["content"] == '{"a": 1}'
    with pytest.raises(rl.RelayError):
        rl.completion_to_dict({"choices": []}, "m")


def test_complete_records_success_and_failure(monkeypatch):
    seen = {}

    async def ok(**kw):
        seen.update(kw)
        return {"model": "stub-model", "choices": [{"message": {"content": '{"facts": []}'}}]}

    monkeypatch.setattr(rl, "_caller", ok)
    out = _run(rl.complete({"messages": [{"role": "user", "content": "x"}], "response_format": {"type": "json_object"}}))
    assert out["choices"][0]["message"]["content"] == '{"facts": []}'
    assert seen["extra_body"] == {"response_format": {"type": "json_object"}}

    async def boom(**kw):
        raise RuntimeError("No LLM provider configured")

    monkeypatch.setattr(rl, "_caller", boom)
    with pytest.raises(rl.RelayError) as e:
        _run(rl.complete({"messages": [{"role": "user", "content": "x"}]}))
    assert e.value.status == 502 and "No LLM provider configured" in e.value.message
    st = rl.status()
    assert st["calls_ok"] == 1 and st["calls_failed"] == 1 and "No LLM provider" in st["last_error"]
    assert st["last_ok_at"] and st["last_error_at"] and st["connected"]["model"] == "stub-model"


class _Req:
    def __init__(self, body=None, bad_json=False):
        self._body, self._bad = body, bad_json

    async def json(self):
        if self._bad:
            raise ValueError("nope")
        return self._body


def _body(resp):
    return json.loads(resp.text)


def test_http_auth_fails_closed():
    denied = SimpleNamespace(check_http_auth=lambda r: False)
    assert _run(rl.handle_chat_completions(denied, _Req({}))).status == 401
    assert _run(rl.handle_models(SimpleNamespace(), _Req())).status == 401  # no checker at all
    assert _run(rl.handle_status(denied, _Req())).status == 401


def test_http_roundtrip(monkeypatch):
    async def ok(**kw):
        return {"choices": [{"message": {"content": "ok"}}]}

    monkeypatch.setattr(rl, "_caller", ok)
    ctx = SimpleNamespace(check_http_auth=lambda r: True)
    r = _run(rl.handle_chat_completions(ctx, _Req({"messages": [{"role": "user", "content": "hi"}]})))
    assert r.status == 200 and _body(r)["choices"][0]["message"]["content"] == "ok"
    assert _run(rl.handle_chat_completions(ctx, _Req(bad_json=True))).status == 400
    models = _body(_run(rl.handle_models(ctx, _Req())))
    assert models["data"][0]["id"] == "stub-model"
    assert _body(_run(rl.handle_status(ctx, _Req())))["calls_ok"] == 1


def test_routes_only_when_enabled(monkeypatch):
    class _Router:
        def __init__(self): self.paths = []
        def add_get(self, p, h): self.paths.append(p)
        def add_post(self, p, h): self.paths.append(p)

    app = SimpleNamespace(router=_Router())
    rl.register_llm_routes(app, SimpleNamespace())
    assert app.router.paths == []
    monkeypatch.setenv("PARLEY_LLM_RELAY", "1")
    rl.register_llm_routes(app, SimpleNamespace())
    assert app.router.paths == ["/v1/llm/models", "/v1/llm/chat/completions", "/v1/llm/status"]


def test_no_model_connected_is_idle_not_a_failure(monkeypatch):
    called = []

    async def never(**kw):
        called.append(kw)

    monkeypatch.setattr(rl, "_caller", never)
    monkeypatch.setattr(rl, "_ready_probe", lambda: False)
    with pytest.raises(rl.RelayError) as e:
        _run(rl.complete({"messages": [{"role": "user", "content": "x"}]}))
    assert e.value.status == 503 and e.value.kind == "no_model" and not called
    st = rl.status()
    assert st["calls_idle"] == 1 and st["calls_failed"] == 0 and st["ready"] is False


def test_unknown_readiness_still_calls(monkeypatch):
    async def ok(**kw):
        return {"choices": [{"message": {"content": "ok"}}]}

    monkeypatch.setattr(rl, "_caller", ok)
    monkeypatch.setattr(rl, "_ready_probe", lambda: None)
    assert _run(rl.complete({"messages": [{"role": "user", "content": "x"}]}))["choices"][0]["message"]["content"] == "ok"


def test_status_reports_the_memory_client_this_process_imports(monkeypatch):
    import types
    from importlib import metadata

    versions = {"hindsight-client": "0.10.1"}

    def fake_distribution(name):
        if name in versions:
            return SimpleNamespace(version=versions[name], locate_file=lambda p: "/gen/site-packages/" + p)
        raise metadata.PackageNotFoundError(name)

    monkeypatch.setattr(metadata, "distribution", fake_distribution)
    monkeypatch.setitem(sys.modules, "hindsight_client", types.SimpleNamespace(__file__="/gen/site-packages/hindsight_client/__init__.py"))
    mc = rl.status()["memory_client"]
    assert mc["hindsight-client"] == "0.10.1" and mc["hindsight-embed"] is None
    assert mc["client_site"] == "/gen/site-packages/"
    assert mc["loaded_from"] == "/gen/site-packages/hindsight_client/__init__.py"
    assert mc["python"] == sys.executable
    monkeypatch.delitem(sys.modules, "hindsight_client")
    assert rl.status()["memory_client"]["loaded_from"] is None


_FACTS = {
    "type": "object", "required": ["facts"], "additionalProperties": False,
    "properties": {"facts": {"type": "array", "items": {
        "type": "object", "required": ["kind"],
        "properties": {"kind": {"enum": ["name", "location"]}},
    }}},
}
_FORMAT = {"type": "json_schema", "json_schema": {"name": "facts", "schema": _FACTS}}


def _relay_replies(monkeypatch, fmt, *replies):
    calls = []

    async def fake(**kw):
        calls.append(kw)
        return {"choices": [{"message": {"content": replies[len(calls) - 1]}}]}

    monkeypatch.setattr(rl, "_caller", fake)
    body = {"messages": [{"role": "user", "content": "Extract facts"}]}
    if fmt:
        body["response_format"] = fmt
    ctx = SimpleNamespace(check_http_auth=lambda r: True)
    return _run(rl.handle_chat_completions(ctx, _Req(body))), calls


@pytest.mark.parametrize("bad,reason", [
    ("- The test parrot is named Biscuit.", "no JSON"),
    ('{"facts":[{}]}', "$.facts[0]: missing required property kind"),
    ('{"facts":[{"kind":"age"}]}', "$.facts[0].kind: value outside enum"),
    ('{"facts":false}', "expected array"),
    ('{"facts":[],"extra":0}', "unexpected property"),
])
def test_schema_retries_once_with_reason(monkeypatch, bad, reason):
    valid = {"facts": [{"kind": "name"}]}
    resp, calls = _relay_replies(monkeypatch, _FORMAT, bad, json.dumps(valid))
    assert resp.status == 200 and len(calls) == 2
    assert json.loads(_body(resp)["choices"][0]["message"]["content"]) == valid
    assert all(c["extra_body"]["response_format"] == _FORMAT for c in calls)
    system = calls[0]["messages"][0]
    assert system["role"] == "system" and json.dumps(_FACTS, separators=(",", ":")) in system["content"]
    assert calls[1]["messages"][:-1] == calls[0]["messages"]
    assert reason in calls[1]["messages"][-1]["content"]
    st = rl.status()
    assert st["json_enforced"] == st["json_repaired"] == st["calls_ok"] == 1
    assert st["json_failed"] == st["calls_failed"] == 0


def test_fenced_array_normalized(monkeypatch):
    fmt = {"type": "json_schema", "json_schema": {"schema": {"type": "array"}}}
    resp, calls = _relay_replies(monkeypatch, fmt, 'Here you go:\n```json\n[{"x":"]"}]\n```')
    assert resp.status == 200 and len(calls) == 1
    assert _body(resp)["choices"][0]["message"]["content"] == '[{"x": "]"}]'
    assert rl.status()["json_repaired"] == 0


@pytest.mark.parametrize("bad", ["[]", '{"x":NaN}', '{"x":{}', None])
def test_json_object_invalid_twice(monkeypatch, bad):
    resp, calls = _relay_replies(monkeypatch, {"type": "json_object"}, bad, "plain text")
    assert resp.status == 502 and len(calls) == 2
    assert "single JSON object" in calls[0]["messages"][0]["content"]
    assert _body(resp)["error"]["type"] == "invalid_response_error"
    st = _body(_run(rl.handle_status(SimpleNamespace(check_http_auth=lambda r: True), _Req())))
    assert st["json_enforced"] == st["json_failed"] == st["calls_failed"] == 1
    assert st["json_repaired"] == st["calls_ok"] == 0


def test_unstructured_reply_untouched(monkeypatch):
    reply = "Some prose\n```json\n{}\n```"
    resp, calls = _relay_replies(monkeypatch, None, reply)
    assert resp.status == 200 and len(calls) == 1
    assert calls[0]["messages"] == [{"role": "user", "content": "Extract facts"}]
    assert _body(resp)["choices"][0]["message"]["content"] == reply
    assert rl.status()["json_enforced"] == 0


def test_request_timeout_bounds_hung_caller(monkeypatch):
    monkeypatch.setenv("PARLEY_LLM_RELAY_TIMEOUT", "3")
    body = {"messages": [{"role": "user", "content": "hi"}]}
    assert rl.plan_call(body)["timeout"] == 3
    assert rl.plan_call(dict(body, timeout=30))["timeout"] == 3
    for value in [0, -1, "1", True, float("nan"), float("inf")]:
        with pytest.raises(rl.RelayError, match="timeout"):
            rl.plan_call(dict(body, timeout=value))

    cancelled = []

    async def hung(**kwargs):
        assert kwargs["timeout"] == .02
        try:
            await asyncio.Future()
        finally:
            cancelled.append(True)

    monkeypatch.setattr(rl, "_caller", hung)
    with pytest.raises(rl.RelayError) as exc:
        _run(asyncio.wait_for(rl.complete(dict(body, timeout=.02)), 1))
    assert exc.value.status == 504 and cancelled
