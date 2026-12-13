"""Usage and skills read routes (parley_route_insights)."""
from __future__ import annotations

from contextlib import contextmanager

from .. import parley_route_insights as insights


class _Analytics:
    def __init__(self, per_call=True):
        self.cutoffs = []
        self.per_call = per_call

    def daily_usage(self, *, started_after):
        self.cutoffs.append(started_after)
        return [{"day": "2026-12-12", "input_tokens": 100, "output_tokens": 10, "cache_read_tokens": 900, "reasoning_tokens": None,
                 "estimated_cost": 0.5, "actual_cost": 0, "sessions": 3, "api_calls": 7},
                {"day": None, "input_tokens": 1}]

    def call_usage_by_route(self, *, started_after):
        if not self.per_call:
            raise RuntimeError("no such table: session_model_usage")
        return [{"model": "gpt-6-astra", "billing_provider": "openai-codex", "input_tokens": 100, "output_tokens": 10,
                 "cache_read_tokens": 900, "reasoning_tokens": 0, "estimated_cost": 0.5, "actual_cost": 0, "sessions": 3,
                 "api_calls": 7, "last_used_at": 1797000000.0}]

    def session_usage_by_route(self, *, started_after):
        return [{"model": "older-model", "billing_provider": "x", "input_tokens": 1, "output_tokens": 1}]

    def session_usage_totals(self, *, started_after):
        return {"total_input": 100, "total_output": 10, "total_cache_read": 900, "total_reasoning": None,
                "total_estimated_cost": 0.5, "total_actual_cost": 0, "total_sessions": 3, "total_api_calls": 7}


def _opener(analytics, opened):
    @contextmanager
    def opener(path):
        opened.append(path)
        yield type("P", (), {"usage_analytics": analytics})()
    return opener


def test_usage_reads_through_hermes_reader_and_shapes_the_rows():
    analytics, opened = _Analytics(), []
    out = insights.read_usage("/x/state.db", 30, now=1_000_000_000.0, opener=_opener(analytics, opened))
    assert opened == ["/x/state.db"]
    assert analytics.cutoffs == [1_000_000_000.0 - 30 * 86400]
    assert out["period_days"] == 30
    assert out["daily"] == [{"day": "2026-12-12", "input_tokens": 100, "output_tokens": 10, "cache_read_tokens": 900,
                             "reasoning_tokens": 0, "estimated_cost": 0.5, "actual_cost": 0, "sessions": 3, "api_calls": 7}]
    assert out["by_model"][0]["model"] == "gpt-6-astra" and out["by_model"][0]["provider"] == "openai-codex"
    assert out["totals"]["cache_read_tokens"] == 900 and out["totals"]["reasoning_tokens"] == 0


def test_usage_falls_back_to_per_session_rows_on_an_older_store():
    out = insights.read_usage("/x", 7, now=1e9, opener=_opener(_Analytics(per_call=False), []))
    assert [m["model"] for m in out["by_model"]] == ["older-model"]


def test_days_are_clamped():
    assert insights.clamp_days("90") == 90
    assert insights.clamp_days("0") == 1 and insights.clamp_days("99999") == 365
    assert insights.clamp_days(None) == 30 and insights.clamp_days("abc") == 30


def test_skills_are_listed_with_enabled_state_in_a_stable_order():
    rows = insights.read_skills(
        catalog=[{"name": "zeta", "description": "z", "category": "b"}, {"name": "alpha", "description": "d" * 900, "category": "b"},
                 {"name": "gog", "description": "google", "category": "a"}, {"name": "", "description": "nameless"}],
        disabled={"alpha"})
    assert [r["name"] for r in rows] == ["gog", "alpha", "zeta"]
    assert [r["enabled"] for r in rows] == [True, False, True]
    assert len(rows[1]["description"]) == 600
