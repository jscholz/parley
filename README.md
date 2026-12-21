# Parley

Parley is a voice-first front end for your agent. The installable web app
talks through a Node proxy to any agent that streams the OpenAI Responses API.
A Python audio bridge handles dictation and hands-free calls.

## Install

Run the Docker commands from the repository root.

### 1. Hermes box

For a complete agent on an x86 Linux host, the [Hermes box](distributions/hermes-box/)
includes Hermes, Parley, long-term memory and backups.

```bash
docker compose -f distributions/hermes-box/compose.yaml up -d --build
```

Open [Parley](http://127.0.0.1:3001) and connect a model in the browser.

### 2. Parley container in front of your own agent

Set the base URL of your agent as seen from the container. Export
`PARLEY_PLATFORM_TOKEN` if it requires a bearer token.

```bash
export PARLEY_PLATFORM_URL=https://agent.example.com
docker compose -f distributions/parley/compose.yaml up -d --build
```

Open [Parley](http://127.0.0.1:3001). See the [container guide](distributions/parley/)
for speech keys, ports and storage.

### 3. Parley from source

For development or machines without Docker, use Node 22+ and run
`install.sh` or start a checkout with `npm start`.

```bash
# curl|bash — clones into ./parley and boots the same stack:
curl -fsSL https://raw.githubusercontent.com/jredacted/parley/master/install.sh | bash

# manual:
git clone https://github.com/jredacted/parley.git
cd parley && cp .env.example .env && npm install && npm start
```

`install.sh` additionally provisions the Python audio-bridge venv
(server-side voice VAD + streaming mic STT). The npm trial below skips the Python environment.

#### Try the demo without cloning

```bash
npx parleyvoo
```

With Node 22+, this starts the PWA at
`http://localhost:3001` plus a bundled demo agent — and prints a **QR
code for your phone** (HTTPS is auto-provisioned with a self-signed
cert, so mic + add-to-home-screen work off-localhost; accept the
one-time browser warning).

On first launch, choose a backend in the browser setup wizard.

- **Cloud key** — paste one API key (OpenRouter by default; any
  OpenAI-compatible endpoint works).
- **Local Ollama** — auto-detected if running; pick an installed model.
  No key, no cloud.
- **My own agent** — point at any `/v1/responses`-speaking server.

Then optionally add a [Deepgram](https://console.deepgram.com) key in
the wizard's voice step — spoken replies start working immediately.
Everything the wizard writes lands in `~/.parley/.env` (or the repo
`.env` in a checkout), so it sticks across restarts. Skip everything
and you get the echo demo agent — the wizard re-offers whenever the
demo is still wired.

### Agent self-install

**Wiring up your own agent backend?** Parley ships with [`AGENTS.md`](AGENTS.md) — a short context file aimed at AI coding assistants (Claude Code, Cursor, Aider, ...). Open the cloned repo in your assistant of choice and say *"set parley up against my agent"*; the file gives it everything it needs (the contract, where to write the adapter, how to test).

### Make it permanent

To run Parley as a service, clone the repo, keep your
`~/.parley/.env`, and wire `npm start` into systemd (see
`backends/hermes/README.md` for a full hermes-backed deployment) or any
process manager. For a trusted cert with no browser warning, put
Tailscale Serve / Caddy / nginx in front — Parley also terminates TLS
directly via `PARLEY_HTTPS_CERT_FILE` / `PARLEY_HTTPS_KEY_FILE`.

### Upgrading from Sidekick

The 2026-08 releases completed the rename: everything is `PARLEY_*` /
`/api/parley/*` / `parley.config.yaml` / `~/.parley/` / `parley.db`,
and legacy `SIDEKICK_*` spellings are no longer read. Coming from a
Sidekick-era install, rename your env vars, config file, and data dir
to the new names before starting (one-time, mechanical), or start
fresh.

## Voice and chat

<p align="center">
  <img src="docs/images/hero-desktop.png" alt="Parley on desktop — session drawer + agent reply with inline Google Maps directions card" width="640" />
  &nbsp;&nbsp;
  <img src="docs/images/hero-mobile.png" alt="Parley on iOS — same conversation in mobile portrait" width="200" />
</p>

Speech providers include Deepgram, ElevenLabs and OpenAI Whisper. The app
supports voice memos, a streaming voice keyboard and hands-free WebRTC calls.
It can run on a Raspberry Pi or a cloud server.

- **Two call styles** — turn-based (your agent answers after you finish speaking, read aloud; transcribed live or when you stop, one switch shared with the mic) and realtime (a speech-to-speech model holds the call and hands real work to your agent; optional camera, every call recorded). Picked per device from the caret beside the call button (or a long-press / right-click); see [docs/LIVE_VOICE.md](docs/LIVE_VOICE.md) for realtime.
- **Background-audio survival** — PWA stays alive on iOS lockscreen so you can talk to the agent while your phone is in your pocket. Pocket-lock overlay absorbs touches; mic + TTS + barge-in keep working.
- **Barge-in** — interrupt the agent mid-sentence by speaking. Client-side Silero VAD + per-device tuning.
- **Per-bubble TTS replay** — every agent reply has a play button. BT headset skip-fwd/back navigates between replies.
- **Extensible right drawer** — Pins and Activity share an internal module host, so future surfaces such as notifications, artifacts, or editor canvases can plug into the same right-side rail. See [Right Drawer Modules](docs/RIGHT_DRAWER_MODULES.md).

## Frontends

| Frontend | Status | Notes |
|---|---|---|
| **Desktop browser** | ✅ Stable | Full feature set. Chrome / Edge / Safari / Firefox. Open `http://localhost:3001` locally, or HTTPS when connecting remotely. |
| **Mobile PWA** | ✅ Stable | Installable web app — "Add to Home Screen" on iOS / "Install app" on Android adds an icon that launches like a native app, no app-store install required. Fastest way to try Parley on a phone. Most features work; backgrounding is best-effort (browsers can suspend mic when the screen locks), and the browser re-asks for mic permission on each cold launch. |
| **iOS / Android native** | 🚧 Coming soon | Capacitor wrapper to fix the mic-permission and background-audio gaps the PWA can't. |

## Backends

The [agent contract](docs/ABSTRACT_AGENT_PROTOCOL.md) describes streaming
`POST /v1/responses` and optional features such as history and search.
The [backends directory](backends/) includes these implementations.

- [Stub](backends/stub/) is the default for local demos and tests, with echo, Gemini and Ollama adapters.
- [Hermes](backends/hermes/) adds multi-platform sessions, tool activity and attachment routing to an existing agent.
- [OpenClaw](backends/openclaw/) supports the drawer, streaming, events, push, pins and unread state.
- [Claude Code](backends/claude-code/) runs through an in-process adapter in source installs.

The [Pi adapter](https://github.com/jredacted/parley/tree/pi-adapter/backends/pi)
is available on the separate `pi-adapter` branch.

## Configure

Two surfaces:

- **`.env`** — secrets (Deepgram, optional API keys). See [`.env.example`](.env.example).
- **`parley.config.yaml`** — non-secret deployment tuning (branding, theme, preferred-models filter, server ports). See [`example.parley.config.yaml`](example.parley.config.yaml). Point parley at it via `PARLEY_CONFIG=/path/to/file`.

The Settings panel inside the app handles per-user preferences (theme, mic device, TTS voice, STT keyterms, etc.) live without restart.

### HTTPS for Voice

Voice capture, push, installable PWA behavior, and WebRTC calling need a browser secure context outside `localhost`. If you open Parley as `http://host:3001` from a phone or another laptop, text chat can work while microphone/call features fail or never request permission.

Parley can terminate HTTPS directly when both TLS files are configured:

```bash
PARLEY_HTTPS_CERT_FILE=/path/to/parley.crt
PARLEY_HTTPS_KEY_FILE=/path/to/parley.key
npm start
```

Equivalent YAML:

```yaml
server:
  https:
    cert_file: /path/to/parley.crt
    key_file: /path/to/parley.key
```

A self-signed cert is enough to create a secure context after the browser trusts or accepts it. For a trusted certificate with no browser warning, put Tailscale Serve, Caddy, nginx, or another TLS proxy in front of the local Parley listener.

## Architecture

Parley is a three-tier system: an installable PWA, a forwarding proxy,
and a pluggable backend. State has a single source of truth per concern —
the backend plugin owns parley-specific state (pins, unread, push) in a
supplemental `parley.db`, while the PWA and proxy are read-through caches
and forwarders. Cross-device sync rides the backend SSE stream.

For the full picture — endpoint inventory, state tiers, and module tree —
see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and the
[agent contract](docs/ABSTRACT_AGENT_PROTOCOL.md). Backend-specific state
details live in each [backend README](backends/).

## Documentation

| Doc | What's in it |
|---|---|
| [Agent contract](docs/ABSTRACT_AGENT_PROTOCOL.md) | The `/v1/*` HTTP+SSE surface a backend MUST implement. Read before forking the proxy or implementing a new backend. |
| [Audio bridge protocol](docs/PARLEY_AUDIO_PROTOCOL.md) | WebRTC data-channel events, dispatch path, listening / barge envelopes. Read before forking `audio-bridge/`. |
| [Architecture](docs/ARCHITECTURE.md) | System diagram, module tree, endpoint inventory. |
| [Canvas protocol](docs/CANVAS.md) | Inline card envelopes (link previews, YouTube embeds, image grids). |
| [Parley skill](skills/parley/SKILL.md) | What to give your **runtime** agent so it knows Parley renders math, media cards, and side-panel documents. Hermes: add `skills/` to `skills.external_dirs`. Other backends: paste it into your agent's instructions. See [`AGENTS.md`](AGENTS.md#telling-the-runtime-agent-what-parley-can-do). |
| [Barge-in](docs/BARGE.md) | Detection algorithm, knobs, file map. Read before tuning sensitivity or debugging false-fires / missed-fires. |
| [Backend READMEs](backends/) | One per backend — install steps, contract pieces implemented, **backend-specific state details**. |

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for dev setup, test commands, and code style. Contributors using AI coding assistants should also read [`AGENTS.md`](AGENTS.md).

## License

MIT — see [`LICENSE`](LICENSE).
