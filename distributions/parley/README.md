# Run Parley in front of your own agent

From the repository root, set the base URL of an agent that implements the
[Responses API contract](../../docs/ABSTRACT_AGENT_PROTOCOL.md). Leave off
`/v1/responses`. Inside the container, localhost refers to the container.

```sh
export PARLEY_PLATFORM_URL=https://agent.example.com
docker compose -f distributions/parley/compose.yaml up -d --build
```

Open http://127.0.0.1:3001. Export any optional settings before starting Compose.

- `PARLEY_PLATFORM_TOKEN` supplies a bearer token.
- `DEEPGRAM_API_KEY` enables the default speech providers. For ElevenLabs or
  OpenAI, set `ELEVENLABS_API_KEY` or `PARLEY_OPENAI_SPEECH_KEY` and select
  `PARLEY_AUDIO_STT_PROVIDER` and `PARLEY_AUDIO_TTS_PROVIDER` as shown in
  [the environment example](../../.env.example).
- `PARLEY_PORT` changes the loopback port on the host. The proxy uses `PORT`
  (3001) inside the image. `PARLEY_AUDIO_PORT` (8643) is internal.

The named volume stores Parley settings and files at `/data` (`PARLEY_HOME`).
The agent owns conversation history. For remote microphones, use HTTPS and
access control. If WebRTC cannot reach the bridge behind Docker NAT on Linux,
use host networking with `HOST=127.0.0.1` and remove the published port mapping.

Both distributions use [one Dockerfile](../common/Dockerfile). The `parley`
target runs the proxy and audio bridge as the unprivileged Node user. The
supervisor stops both if either exits, and Compose restarts the container.
To build manually, run this from the repository root.

```sh
docker build -f distributions/common/Dockerfile --target parley -t parley .
```
