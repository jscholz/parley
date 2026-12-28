"""parley_setup — the /v1/setup extension, with a fake hermes CLI and no network."""
from __future__ import annotations

import asyncio
import json
import logging
import queue
import threading
import time

import pytest

from .. import parley_setup as ps

KEY = "sk-or-v1-SECRETSECRETSECRET"

AUTH_LIST_EXHAUSTED = """openrouter (1 credentials):
  #1  OPENROUTER_API_KEY   api_key id=42df61 priority=0 env:OPENROUTER_API_KEY exhausted (402) (59m 9s left) ←

"""
AUTH_LIST_OK = """openai-codex (1 credentials):
  #1  openai-codex-oauth-1 oauth   id=a1b2c3 priority=0 manual ←

openrouter (2 credentials):
  #1  OPENROUTER_API_KEY   api_key id=42df61 priority=0 env:OPENROUTER_API_KEY rate-limited credit_balance_exhausted (402)
  #2  second               api_key id=99aa11 priority=1 manual

"""
DEVICE_LINES = [
    "To continue, follow these steps:\n",
    "  1. Open this URL in your browser:\n",
    "     \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n",
    "  2. Enter this code:\n",
    "     \x1b[1;93mAFFT-6CGBM\x1b[0m\n",
    "Waiting for sign-in... (press Ctrl+C to cancel)\n",
]


class FakeProc:
    """A Popen stand-in whose stdout the test feeds line by line."""

    def __init__(self):
        self.lines: "queue.Queue" = queue.Queue()
        self.rc = None
        self.terminated = False
        self.stdout = self._iter()

    def _iter(self):
        while True:
            item = self.lines.get()
            if item is None:
                return
            yield item

    def feed(self, *lines):
        for ln in lines:
            self.lines.put(ln)

    def exit(self, rc, *last_lines):
        self.feed(*last_lines)
        self.rc = rc
        self.lines.put(None)

    def poll(self):
        return self.rc

    def wait(self):
        while self.rc is None:
            time.sleep(0.005)
        return self.rc

    def terminate(self):
        self.terminated = True
        if self.rc is None:
            self.exit(-15)


class FakeCli:
    def __init__(self):
        self.calls = []
        self.auth_list = (0, "")
        self.add_result = (0, 'Added openrouter API key credential #1: "openrouter-1"\n')
        self.proc = FakeProc()

    def run(self, args, timeout=60):
        self.calls.append(list(args))
        if args[:2] == ["auth", "list"]:
            return self.auth_list
        if args[:2] == ["auth", "add"]:
            return self.add_result
        return (0, "")

    def spawn(self, args):
        self.calls.append(list(args))
        return self.proc


@pytest.fixture()
def env(monkeypatch):
    """Fresh module state with every outside collaborator faked."""
    d = ps.Deps()
    d.cli = FakeCli()
    d.activated = []
    d.env_secrets = {}
    d.http_calls = []
    d.http_answers = {}
    d.config = {"model": {"provider": "openai-api", "default": "gpt-6-astra"}}
    d.creds = {}

    def http(url, headers, timeout):
        d.http_calls.append((url, dict(headers)))
        ans = d.http_answers.get(url, (200, b'{"data": {}}'))
        if isinstance(ans, Exception):
            raise ans
        return ans
    d.http = http
    d.activate = lambda provider, model, base_url="", key_env="": d.activated.append((provider, model, base_url, key_env))
    d.save_env_secret = lambda k, v: d.env_secrets.__setitem__(k, v)
    d.read_config = lambda: d.config
    d.credentialed = lambda provider: d.creds.get(provider, False)
    monkeypatch.setattr(ps, "deps", d)
    monkeypatch.delenv("PARLEY_SETUP_WIZARD", raising=False)
    ps._flows.clear()
    ps.invalidate_status_cache()
    yield d
    for f in list(ps._flows.values()):
        ps.cancel_flow(f.flow_id)
    ps._flows.clear()


def settle(flow_id, timeout=3.0):
    flow = ps.get_flow(flow_id)
    assert flow is not None
    assert flow.done.wait(timeout), f"flow did not settle (status={flow.status})"
    return flow.view()


def wait_status(flow_id, status, timeout=3.0):
    end = time.time() + timeout
    while time.time() < end:
        v = ps.get_flow(flow_id).view()
        if v["status"] == status:
            return v
        time.sleep(0.01)
    raise AssertionError(f"never reached {status}: {ps.get_flow(flow_id).view()}")


# ── status ───────────────────────────────────────────────────────────────

def test_blank_box_needs_setup_and_lists_grouped_options(env):
    doc = ps.setup_document()
    assert doc["needs_setup"] is True and doc["chat"]["status"] == "missing"
    by_id = {o["id"]: o for o in doc["options"]}
    assert [by_id[i]["group"] for i in ("openrouter", "openai", "anthropic", "gemini", "chatgpt", "endpoint")] == \
        ["key", "key", "key", "key", "subscription", "self-hosted"]
    assert by_id["chatgpt"]["kind"] == "device-code" and by_id["chatgpt"]["fields"] == []
    assert by_id["openrouter"]["fields"][0] == {"name": "api_key", "label": "API key", "type": "secret", "required": True,
                                               "placeholder": "sk-or-…", "help_url": "https://openrouter.ai/keys"}
    # internal routing data never leaves the plugin
    assert all("provider" not in o and "validator" not in o for o in doc["options"])


def test_fresh_hermes_config_with_a_hosted_url_and_no_key_needs_setup(env):
    """What a blank Hermes 1.0.6 actually ships (seen on the box 2026-12-19):
    provider auto, a default model, OpenRouter's URL, no credential anywhere.
    The base_url must not be mistaken for a self-hosted endpoint."""
    env.config = {"model": {"provider": "auto", "default": "anthropic/claude-opus-4.6",
                            "base_url": "https://openrouter.ai/api/v1"}}
    env.cli.auth_list = (0, "")
    doc = ps.setup_document()
    assert doc["needs_setup"] is True and doc["chat"]["status"] == "missing"


def test_remote_self_hosted_url_is_ready_without_a_credential(env):
    env.config = {"model": {"provider": "auto", "default": "qwen", "base_url": "https://llm.example.internal/v1"}}
    env.cli.auth_list = (0, "")
    assert ps.setup_document()["needs_setup"] is False


def test_working_oauth_model_never_needs_setup_and_spawns_nothing(env):
    """The reference install: openai-codex with an OAuth credential."""
    env.config = {"model": {"provider": "openai-codex", "default": "gpt-6-astra"}}
    env.creds = {"openai-codex": True}
    doc = ps.setup_document()
    assert doc["needs_setup"] is False
    assert doc["chat"] == {"status": "ready", "provider": "openai-codex", "provider_label": "ChatGPT", "model": "gpt-6-astra"}
    assert env.cli.calls == [], "a working install must not pay for a CLI subprocess at page load"


def test_local_endpoint_is_ready_without_any_credential(env):
    env.config = {"model": {"provider": "custom:local-fallback", "default": "qwen", "base_url": "http://127.0.0.1:8000/v1"}}
    doc = ps.setup_document(detail=True)
    assert doc["needs_setup"] is False and doc["chat"]["status"] == "ready"
    assert doc["chat"]["provider_label"] == "Your own server"
    assert env.cli.calls == []


@pytest.mark.parametrize("case", ["config-unreadable", "cli-missing", "opt-out", "probe-raises"])
def test_in_doubt_means_no_setup(env, monkeypatch, case):
    if case == "config-unreadable":
        env.read_config = lambda: None
    elif case == "cli-missing":
        env.cli.auth_list = (127, "could not run hermes")
    elif case == "opt-out":
        monkeypatch.setenv("PARLEY_SETUP_WIZARD", "0")
    elif case == "probe-raises":
        env.credentialed = lambda provider: None
        env.cli.auth_list = (0, "openai-api (1 credentials):\n  #1  k   api_key id=1 priority=0 manual\n\n")
    assert ps.setup_document()["needs_setup"] is False


# The chat model's own credential is missing (2026-12-28, a rehearsal box): Hermes
# only reaches another provider through the configured fallback chain.
LOCAL_FALLBACK_LIST = ("custom:local-fallback (1 credentials):\n"
                       "  #1  local-fallback       api_key id=63e433 priority=0 config:local-fallback \u2190\n\n")
CODEX_NO_FALLBACK = {"model": {"provider": "openai-codex", "default": "gpt-6-astra"}}
CODEX_LOCAL_FALLBACK = {
    "model": {"provider": "openai-codex", "default": "gpt-6-astra"},
    "providers": {"local-fallback": {"name": "local-fallback", "url": "http://127.0.0.1:8000/v1"}},
    "fallback_providers": [{"provider": "custom:local-fallback", "model": "qwen", "base_url": "http://127.0.0.1:8000/v1",
                            "api_mode": "chat_completions"}],
}


def test_missing_sign_in_with_a_down_local_fallback_needs_setup(env):
    """The observed case: no ChatGPT sign-in; the fallback's local server has a
    placeholder credential but is not running. Nothing can answer → wizard."""
    env.config = CODEX_LOCAL_FALLBACK
    env.cli.auth_list = (0, LOCAL_FALLBACK_LIST)
    env.http_answers["http://127.0.0.1:8000/v1/models"] = ConnectionRefusedError(111, "refused")
    doc = ps.setup_document()
    assert doc["needs_setup"] is True
    assert doc["chat"]["status"] == "missing" and doc["chat"]["provider"] == "openai-codex"
    assert "fallback" not in doc["chat"]
    assert [u for u, _ in env.http_calls] == ["http://127.0.0.1:8000/v1/models"]


def test_missing_sign_in_with_a_running_local_fallback_is_no_gate_but_says_missing(env):
    env.config = CODEX_LOCAL_FALLBACK
    env.cli.auth_list = (0, LOCAL_FALLBACK_LIST)
    env.http_answers["http://127.0.0.1:8000/v1/models"] = (200, b'{"data": []}')
    doc = ps.setup_document()
    assert doc["needs_setup"] is False
    assert doc["chat"]["status"] == "missing"
    assert doc["chat"]["fallback"] == {"provider": "custom:local-fallback", "provider_label": "Your own server", "model": "qwen"}


def test_custom_fallback_without_its_own_url_uses_the_providers_entry(env):
    cfg = {**CODEX_LOCAL_FALLBACK, "fallback_providers": [{"provider": "custom:local-fallback", "model": "qwen"}]}
    env.config = cfg
    env.cli.auth_list = (0, "")
    env.http_answers["http://127.0.0.1:8000/v1/models"] = (401, b"")      # something is listening
    doc = ps.setup_document()
    assert doc["needs_setup"] is False and doc["chat"]["fallback"]["model"] == "qwen"


def test_missing_sign_in_and_no_fallback_needs_setup_even_with_unrelated_keys(env):
    """A key for some other provider is not an alternative Hermes would use."""
    env.config = CODEX_NO_FALLBACK
    env.cli.auth_list = (0, LOCAL_FALLBACK_LIST + "anthropic (1 credentials):\n  #1  k   api_key id=1 priority=0 manual\n\n")
    doc = ps.setup_document()
    assert doc["needs_setup"] is True and doc["chat"]["status"] == "missing"
    assert env.http_calls == []


def test_hosted_fallback_with_a_usable_key_counts(env):
    env.config = {**CODEX_NO_FALLBACK, "fallback_model": {"provider": "anthropic", "model": "claude-sonnet-5.5"}}
    env.cli.auth_list = (0, "anthropic (1 credentials):\n  #1  k   api_key id=1 priority=0 manual\n\n")
    doc = ps.setup_document()
    assert doc["needs_setup"] is False and doc["chat"]["status"] == "missing"
    assert doc["chat"]["fallback"]["provider"] == "anthropic"


def test_hosted_fallback_whose_key_is_exhausted_does_not_count(env):
    env.config = {**CODEX_NO_FALLBACK, "fallback_providers": [{"provider": "openrouter", "model": "x/y"}]}
    env.cli.auth_list = (0, AUTH_LIST_EXHAUSTED)
    assert ps.setup_document()["needs_setup"] is True


def test_hosted_fallback_without_any_credential_does_not_count(env):
    env.config = {**CODEX_NO_FALLBACK, "fallback_providers": [{"provider": "openrouter", "model": "x/y"}]}
    env.cli.auth_list = (0, "")
    assert ps.setup_document()["needs_setup"] is True


def test_unusable_credential_is_an_error_with_the_cli_words_not_a_gate(env):
    env.config = {"model": {"provider": "openrouter", "default": "anthropic/claude-sonnet-5.5"}}
    env.creds = {"openrouter": True}
    env.cli.auth_list = (0, AUTH_LIST_EXHAUSTED)
    assert ps.setup_document()["chat"]["status"] == "ready"          # page load: no subprocess, no detail
    doc = ps.setup_document(detail=True)
    assert doc["needs_setup"] is False
    assert doc["chat"]["status"] == "error"
    assert doc["chat"]["detail"] == "exhausted (402) (59m 9s left)"


def test_parse_auth_list_one_usable_credential_is_enough(env):
    parsed = ps.parse_auth_list(AUTH_LIST_OK)
    assert [c["unusable"] for c in parsed["openrouter"]] == [True, False]
    assert parsed["openrouter"][0]["detail"] == "rate-limited credit_balance_exhausted (402)"
    assert parsed["openai-codex"] == [{"unusable": False, "detail": ""}]
    env.config = {"model": {"provider": "openrouter", "default": "x"}}
    env.creds = {"openrouter": True}
    env.cli.auth_list = (0, AUTH_LIST_OK)
    assert ps.setup_document(detail=True)["chat"]["status"] == "ready"


# ── api-key flow ─────────────────────────────────────────────────────────

def test_api_key_success_stores_credential_then_activates_model(env):
    env.http_answers["https://openrouter.ai/api/v1/key"] = (200, json.dumps({"data": {"limit_remaining": 4.2}}).encode())
    env.http_answers["https://openrouter.ai/api/v1/credits"] = (200, json.dumps({"data": {"total_credits": 10, "total_usage": 1}}).encode())
    started = ps.start_connect("openrouter", {"api_key": KEY})
    assert started["kind"] == "api-key" and started["status"] in ("starting", "verifying", "done")
    done = settle(started["flow_id"])
    assert done["status"] == "done" and done["message"] == "Connected: OpenRouter · anthropic/claude-sonnet-5.5"
    assert env.cli.calls == [["auth", "add", "openrouter", "--type", "api-key", f"--api-key={KEY}"]]
    assert env.activated == [("openrouter", "anthropic/claude-sonnet-5.5", "", "")]
    # the key travels in a header, never in a URL
    assert all(KEY not in url for url, _ in env.http_calls)
    assert env.http_calls[0][1] == {"Authorization": f"Bearer {KEY}"}


def test_api_key_with_explicit_model(env):
    v = settle(ps.start_connect("openai", {"api_key": "sk-abcdef123456"}, "gpt-6-sol")["flow_id"])
    assert v["status"] == "done"
    assert env.activated == [("openai-api", "gpt-6-sol", "", "")]
    with pytest.raises(ps.SetupError):
        ps.start_connect("openai", {"api_key": "sk-abcdef123456"}, "bad model; rm -rf")


def test_no_credit_is_an_error_before_anything_is_stored(env):
    env.http_answers["https://openrouter.ai/api/v1/key"] = (200, json.dumps({"data": {"limit_remaining": 0}}).encode())
    v = settle(ps.start_connect("openrouter", {"api_key": KEY})["flow_id"])
    assert v["status"] == "error" and "no credit left" in v["error"]
    assert env.cli.calls == [] and env.activated == []


def test_no_credit_on_the_account_with_an_unlimited_key(env):
    env.http_answers["https://openrouter.ai/api/v1/key"] = (200, json.dumps({"data": {"limit_remaining": None}}).encode())
    env.http_answers["https://openrouter.ai/api/v1/credits"] = (200, json.dumps({"data": {"total_credits": 5, "total_usage": 5.0}}).encode())
    v = settle(ps.start_connect("openrouter", {"api_key": KEY})["flow_id"])
    assert v["status"] == "error" and "no credit left" in v["error"] and env.cli.calls == []


def test_rejected_key_surfaces_the_providers_own_words(env):
    env.http_answers["https://api.anthropic.com/v1/models"] = (401, b'{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}')
    v = settle(ps.start_connect("anthropic", {"api_key": "sk-ant-nope-nope"})["flow_id"])
    assert v == {**v, "status": "error", "error": "invalid x-api-key"}
    assert env.cli.calls == []


def test_validator_network_failure_does_not_block(env):
    env.http_answers["https://openrouter.ai/api/v1/key"] = OSError("network unreachable")
    v = settle(ps.start_connect("openrouter", {"api_key": KEY})["flow_id"])
    assert v["status"] == "done" and "Could not reach OpenRouter" in v["message"]
    assert env.activated == [("openrouter", "anthropic/claude-sonnet-5.5", "", "")]


def test_cli_failure_is_an_error_with_its_last_lines_redacted(env):
    env.cli.add_result = (1, f"Traceback\nprovider said no to {KEY}\nUnknown provider 'openrouter'\n")
    v = settle(ps.start_connect("openrouter", {"api_key": KEY})["flow_id"])
    assert v["status"] == "error" and "Unknown provider" in v["error"]
    assert KEY not in v["error"] and "•••" in v["error"]
    assert env.activated == []


def test_secrets_never_reach_logs_or_any_get(env, caplog):
    caplog.set_level(logging.DEBUG)
    env.cli.add_result = (1, f"bad key {KEY}\n")
    failed = settle(ps.start_connect("openrouter", {"api_key": KEY})["flow_id"])
    env.cli.add_result = (0, "Added\n")
    ok = settle(ps.start_connect("openrouter", {"api_key": KEY})["flow_id"])
    ep = settle(ps.start_connect("endpoint", {"base_url": "http://10.0.0.5:8000/v1", "api_key": KEY, "model": "m1"})["flow_id"])
    everything = json.dumps([failed, ok, ep, ps.setup_document(), ps.setup_document(detail=True),
                             [f.view() for f in ps._flows.values()]]) + caplog.text
    assert KEY not in everything and KEY[:12] not in everything
    assert env.env_secrets == {ps.ENDPOINT_KEY_ENV: KEY}      # stored, write-only


def test_required_field_and_unknown_option(env):
    with pytest.raises(ps.SetupError) as e:
        ps.start_connect("openrouter", {})
    assert "API key is required" in str(e.value)
    with pytest.raises(ps.SetupError) as e:
        ps.start_connect("nope", {"api_key": "x"})
    assert e.value.status == 404
    with pytest.raises(ps.SetupError):
        ps.start_connect("openrouter", {"api_key": "line\nbreak"})


# ── device-code flow ─────────────────────────────────────────────────────

def test_device_code_parses_url_and_code_through_ansi_then_completes(env):
    started = ps.start_connect("chatgpt", {})
    fid = started["flow_id"]
    assert started["kind"] == "device-code"
    env.cli.proc.feed(*DEVICE_LINES)
    waiting = wait_status(fid, "waiting")
    assert waiting["verification_url"] == "https://auth.openai.com/codex/device"
    assert waiting["user_code"] == "AFFT-6CGBM"
    assert waiting["expires_at"] == pytest.approx(waiting["created_at"] + ps.DEVICE_TIMEOUT_S)
    assert env.activated == [], "nothing is switched until the sign-in is approved"
    env.cli.proc.exit(0, 'Added openai-codex OAuth credential #1: "openai-codex-oauth-1"\n')
    done = settle(fid)
    assert done["status"] == "done" and done["message"] == "Connected: ChatGPT · gpt-6-astra"
    assert env.cli.calls == [["auth", "add", "openai-codex", "--type", "oauth", "--no-browser", "--timeout", "900"]]
    assert env.activated == [("openai-codex", "gpt-6-astra", "", "")]


def test_device_code_failure_reports_the_cli_words(env):
    fid = ps.start_connect("chatgpt", {})["flow_id"]
    env.cli.proc.feed(*DEVICE_LINES)
    wait_status(fid, "waiting")
    env.cli.proc.exit(1, "Login failed: access was denied by the user\n")
    v = settle(fid)
    assert v["status"] == "error" and v["error"] == "Login failed: access was denied by the user"
    assert env.activated == []


def test_device_code_cancel_terminates_the_process(env):
    fid = ps.start_connect("chatgpt", {})["flow_id"]
    env.cli.proc.feed(*DEVICE_LINES)
    wait_status(fid, "waiting")
    assert ps.cancel_flow(fid) == {"ok": True, "status": "cancelled"}
    assert env.cli.proc.terminated is True
    assert settle(fid)["status"] == "cancelled" and env.activated == []
    assert ps.cancel_flow("does-not-exist") == {"ok": True, "status": "expired"}


def test_device_code_times_out(env, monkeypatch):
    monkeypatch.setattr(ps, "DEVICE_TIMEOUT_S", 0.05)
    monkeypatch.setattr(ps, "DEVICE_GRACE_S", 0.05)
    fid = ps.start_connect("chatgpt", {})["flow_id"]
    env.cli.proc.feed(*DEVICE_LINES)
    v = settle(fid)
    assert v["status"] == "error" and "expired" in v["error"]
    assert env.cli.proc.terminated is True and env.activated == []


def test_one_live_sign_in_at_a_time_a_new_attempt_replaces_it(env):
    first = ps.start_connect("chatgpt", {})["flow_id"]
    first_proc = env.cli.proc
    first_proc.feed(*DEVICE_LINES)
    wait_status(first, "waiting")
    env.cli.proc = FakeProc()
    second = ps.start_connect("chatgpt", {})["flow_id"]
    assert settle(first)["status"] == "cancelled" and first_proc.terminated is True
    assert sum(1 for f in ps._flows.values() if not f.done.is_set()) == 1
    ps.cancel_flow(second)


def test_expired_flows_are_dropped_and_their_process_stopped(env, monkeypatch):
    fid = ps.start_connect("chatgpt", {})["flow_id"]
    env.cli.proc.feed(*DEVICE_LINES)
    wait_status(fid, "waiting")
    monkeypatch.setattr(ps, "FLOW_TTL_S", 0)
    time.sleep(0.01)
    assert ps.get_flow(fid) is None
    assert env.cli.proc.terminated is True


# ── self-hosted endpoint ─────────────────────────────────────────────────

MODELS = json.dumps({"object": "list", "data": [{"id": "qwen4-35b"}, {"id": "small"}]}).encode()


def test_endpoint_probe_lists_models_and_sends_the_key_as_a_header(env):
    env.http_answers["http://10.0.0.5:8000/v1/models"] = (200, MODELS)
    out = ps.probe("endpoint", {"base_url": "http://10.0.0.5:8000/v1/", "api_key": KEY})
    assert out == {"ok": True, "models": ["qwen4-35b", "small"], "detail": ""}
    assert env.http_calls == [("http://10.0.0.5:8000/v1/models", {"Authorization": f"Bearer {KEY}"})]
    with pytest.raises(ps.SetupError):
        ps.probe("endpoint", {"base_url": "ftp://x"})
    with pytest.raises(ps.SetupError):
        ps.probe("openrouter", {"api_key": KEY})


def test_endpoint_connect_uses_first_model_and_keeps_the_key_in_env(env):
    env.http_answers["http://10.0.0.5:8000/v1/models"] = (200, MODELS)
    v = settle(ps.start_connect("endpoint", {"base_url": "http://10.0.0.5:8000/v1", "api_key": KEY})["flow_id"])
    assert v["status"] == "done"
    assert env.activated == [("custom", "qwen4-35b", "http://10.0.0.5:8000/v1", ps.ENDPOINT_KEY_ENV)]
    assert env.cli.calls == [], "a self-hosted endpoint adds no pooled credential"


def test_endpoint_unknown_model_and_unreachable_server(env):
    env.http_answers["http://10.0.0.5:8000/v1/models"] = (200, MODELS)
    v = settle(ps.start_connect("endpoint", {"base_url": "http://10.0.0.5:8000/v1", "model": "nope"})["flow_id"])
    assert v["status"] == "error" and "qwen4-35b" in v["error"]
    env.http_answers["http://10.0.0.9:1/v1/models"] = OSError("refused")
    v = settle(ps.start_connect("endpoint", {"base_url": "http://10.0.0.9:1/v1"})["flow_id"])
    assert v["status"] == "error" and "Enter the model name" in v["error"]
    # unreachable but the user named the model: goes ahead, with the warning
    v = settle(ps.start_connect("endpoint", {"base_url": "http://10.0.0.9:1/v1", "model": "m"})["flow_id"])
    assert v["status"] == "done" and "Could not reach" in v["message"]
    assert env.activated[-1] == ("custom", "m", "http://10.0.0.9:1/v1", "")


# ── HTTP layer ───────────────────────────────────────────────────────────

class _Req:
    def __init__(self, body=None, match=None, query=None):
        self._body, self.match_info, self.query = body, match or {}, query or {}

    async def json(self):
        if self._body is None:
            raise ValueError("no body")
        return self._body


def _json(resp):
    return json.loads(resp.text)


def test_http_handlers_round_trip(env):
    adapter = object()

    async def go():
        doc = await ps.handle_setup(adapter, _Req())
        assert doc.status == 200 and _json(doc)["needs_setup"] is True
        bad = await ps.handle_connect(adapter, _Req({"option_id": "openrouter", "values": {}}))
        assert bad.status == 400 and "required" in _json(bad)["error"]["message"]
        ok = await ps.handle_connect(adapter, _Req({"option_id": "openrouter", "values": {"api_key": KEY}}))
        fid = _json(ok)["flow_id"]
        for _ in range(200):
            got = _json(await ps.handle_flow(adapter, _Req(match={"flow_id": fid}), False))
            if got["status"] == "done":
                break
            await asyncio.sleep(0.01)
        assert got["status"] == "done" and KEY not in json.dumps(got)
        assert (await ps.handle_flow(adapter, _Req(match={"flow_id": "x"}), False)).status == 400
        assert (await ps.handle_flow(adapter, _Req(match={"flow_id": "unknownflow1234"}), False)).status == 404
        assert _json(await ps.handle_flow(adapter, _Req(match={"flow_id": fid}), True))["ok"] is True
    asyncio.run(go())


def test_http_status_never_gates_when_the_probe_blows_up(env):
    def boom():
        raise RuntimeError("hermes moved")
    env.read_config = boom

    async def go():
        resp = await ps.handle_setup(object(), _Req())
        assert resp.status == 200 and _json(resp)["needs_setup"] is False
    asyncio.run(go())


def test_http_requires_the_platform_token(env):
    class Adapter:
        def check_http_auth(self, request):
            return False

    async def go():
        assert (await ps.handle_setup(Adapter(), _Req())).status == 401
        assert (await ps.handle_connect(Adapter(), _Req({"option_id": "openrouter", "values": {"api_key": KEY}}))).status == 401
    asyncio.run(go())
    assert ps._flows == {}


def test_routes_registered_and_catalogued():
    paths = []

    class R:
        def add_get(self, p, h): paths.append(("GET", p))
        def add_post(self, p, h): paths.append(("POST", p))

    class App:
        router = R()
    ps.register_setup_routes(App(), object())
    assert ("GET", "/v1/setup") in paths and ("POST", "/v1/setup/connect") in paths and len(paths) == 5
    from .. import parley_capabilities as caps
    assert caps.families_for_paths([p for _, p in paths]) == ["setup"]


def test_strip_ansi_and_redact():
    assert ps.strip_ansi("\x1b[1;93mAFFT-6CGBM\x1b[0m") == "AFFT-6CGBM"
    assert ps.redact(f"key {KEY} and {KEY}", [KEY, ""]) == "key ••• and •••"
