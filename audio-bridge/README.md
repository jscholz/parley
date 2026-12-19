# Audio bridge (`audio-bridge/`)

Standalone Python aiortc service. Owns WebRTC signaling + STT + TTS +
barge detection — long-lived process so it survives PWA reloads and
isolates audio failure modes from the proxy.

## Files

| File | Owns |
|---|---|
| `bridge.py` | Service entry point. Runs the aiohttp app on `:8643`. |
| `signaling.py` | `/v1/rtc/*` WebRTC signaling endpoints (offer / answer / ICE). |
| `peer.py` | RTCPeerConnection lifecycle — terminates a single browser peer. |
| `stt_bridge.py` | Live STT during the WebRTC call. Emits transcripts on the data channel. |
| `tts_bridge.py` | TTS playback over the WebRTC audio track. |
| `dispatch_listener.py` | Per-turn `/api/parley/stream` subscription (`?live_only=1`) so the bridge knows when the agent's reply text is ready to TTS. |
| `providers/` | STT + TTS provider adapters (Deepgram is the default for both; ElevenLabs and OpenAI are selectable). See "Speech providers" below. |
| `live_voice.py` | Peer mode `live`: relays the call to a Realtime-compatible speech-to-speech server and delegates to the agent. See [`docs/LIVE_VOICE.md`](../docs/LIVE_VOICE.md). |
| `live_protocol.py` | Every event name and message shape of that server protocol, in one module. |
| `agent_turn.py` | Ask the agent something through the proxy and wait for its reply (live voice's `ask_agent`). |
| `catalogue.py` | `GET /v1/providers`: the provider catalogue a setup screen renders. |
| `pcm.py` | Streaming sample-rate conversion for 16-bit mono PCM. |
| `tests/` | Pytest suite — runs against the in-process app. |
| `parley-audio.service` | systemd unit installed under `~/.config/systemd/user/`. |

## Speech providers

Selected at boot from the environment (`config.py` `voice_config_from_env`);
with nothing set the bridge uses Deepgram for both, as before.

| Slot | `PARLEY_AUDIO_…_PROVIDER` | Key | Declares |
|---|---|---|---|
| speech to text | `deepgram` (default) | `DEEPGRAM_API_KEY` | live, interim, batch, diarize, keyterms |
| speech to text | `elevenlabs` | `ELEVENLABS_API_KEY` | live, interim, batch, diarize, keyterms |
| speech to text | `openai` | `PARLEY_OPENAI_SPEECH_KEY`, else `OPENAI_API_KEY` | live, interim, batch, keyterms |
| text to speech | `deepgram_aura` (default) | `DEEPGRAM_API_KEY` | streaming |
| text to speech | `elevenlabs` | `ELEVENLABS_API_KEY` | streaming |
| text to speech | `openai` | `PARLEY_OPENAI_SPEECH_KEY`, else `OPENAI_API_KEY` | streaming |

Optional: `PARLEY_AUDIO_STT_MODEL`, `PARLEY_AUDIO_STT_LANGUAGE`,
`PARLEY_AUDIO_TTS_VOICE`, `PARLEY_AUDIO_TTS_MODEL`, and
`PARLEY_OPENAI_SPEECH_BASE_URL` / `PARLEY_ELEVENLABS_BASE_URL` to point an
adapter at another server that implements the same routes.

Every provider registers a `ProviderInfo` (`providers/base.py`) listing its
capabilities. A request that needs one the selected provider lacks is
answered **501** before any work starts: a call or dictation needs `live`,
`/v1/transcribe` needs `batch`, `/v1/transcribe-diarized` needs `diarize`
(so a meeting recorded with OpenAI selected keeps its plain transcript and
the proxy logs why there are no speaker labels).

`GET /v1/providers` (proxied as `GET /api/parley/speech/providers`) returns
the catalogue: per slot, the selected provider and whether its key is
present, and each option's fields, environment variable names and
capabilities. It never returns a value. The bridge reads the environment
once at boot, so a changed selection or key shows after a restart.

The ElevenLabs and OpenAI adapters were written from the providers'
documentation and tested against local fakes only; each module's header
says what is unverified against the real service.

Adding a provider: implement `STTProvider` / `TTSProvider`, register it
with a `ProviderInfo`, import it in `providers/__init__.py`, and give it
tests against a local fake (`tests/fakes.py`). TTS must yield 16 kHz mono
16-bit little-endian PCM; STT receives the same in 20 ms frames.

## Live voice

A third call mode, `live`, beside `stream` and `talk`: a speech-to-speech
model holds the conversation and calls `ask_agent` to hand work to the
user's agent. On when `PARLEY_LIVE_URL` names a server that speaks the
OpenAI Realtime protocol (OpenAI's, or a local one); optional
`PARLEY_LIVE_API_KEY`, `PARLEY_LIVE_MODEL`, `PARLEY_LIVE_VOICE`. The
contract such a server must meet, and everything else about the mode, is
in [`docs/LIVE_VOICE.md`](../docs/LIVE_VOICE.md).

## Wire protocol

See [`docs/PARLEY_AUDIO_PROTOCOL.md`](../docs/PARLEY_AUDIO_PROTOCOL.md)
for the data-channel events, dispatch path, listening + barge
envelopes.

## How the bridge fits

```
PWA (browser) <—WebRTC—> audio-bridge (Python)
                                |
                                | /api/parley/messages (POST text)
                                | /api/parley/stream (?live_only=1)
                                v
                        Node proxy (port 3001)
                                |
                                v
                          Hermes plugin (port 8645)
```

The bridge is a peer of the PWA: both POST messages through the proxy
and subscribe to the SSE multiplexer. The proxy is the single agent
gateway — bridge → agent never bypasses it.

See the top-level [`README.md`](../README.md) for the full architecture.
