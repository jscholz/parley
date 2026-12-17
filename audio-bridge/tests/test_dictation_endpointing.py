"""Dictation peers wait longer for silence before Deepgram closes a phrase (2026-12-17)."""
from config import ProviderSpec

import stt_bridge


def _spec():
    return ProviderSpec(provider="deepgram", options={"endpointing": 300, "model": "nova-3"})


def test_stream_peers_get_the_dictation_endpoint():
    out = stt_bridge.dictation_spec(_spec(), "stream")
    assert out.options["endpointing"] == stt_bridge.DICTATION_ENDPOINTING_MS
    assert out.options["model"] == "nova-3"


def test_calls_keep_the_short_endpoint_and_the_base_is_untouched():
    base = _spec()
    assert stt_bridge.dictation_spec(base, "talk").options["endpointing"] == 300
    stt_bridge.dictation_spec(base, "stream")
    assert base.options["endpointing"] == 300
