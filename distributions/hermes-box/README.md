# Hermes box

One container with everything Parley needs on a machine of its own: the Hermes
agent, the Parley web app and its voice service, and long-term memory. It runs
on a plain x86 Linux machine; no GPU is needed.

```
docker compose -f distributions/hermes-box/compose.yaml up -d --build
open http://127.0.0.1:3001        # first run: connect a model in the browser
```

Nothing has to be configured beforehand. `distributions/hermes-box/box.env` (copy
`box.env.example`) is only for handing someone a box that already has keys, or
for moving ports.

## Upgrading an existing box

Move any local env files from the old `docker` directory beside this Compose
file. Keep using the same `-p` or `COMPOSE_PROJECT_NAME` if you set one.
The default project remains `docker`, so Compose reuses `docker_parley-box-data`.

## Run the box as your own user

By default the box's services run as the image's own user (`hermes`, 10000:10000),
which is right for a box that keeps everything in its Docker volume. When the box
shares folders with you — its data in a folder of yours instead of a volume, a
projects folder, a backup folder — run it as yourself, so shared folders just work:
what the box writes is yours on the host, and it can use what you own, with no
`chown` or ACLs. In `box.env`, with the numbers `id -u` and `id -g` print:

```
HERMES_UID=1000
HERMES_GID=1000
```

These are Hermes' own settings (its start-up renames the `hermes` user to those
ids; processes still start as root and drop to it, `docker exec -u hermes` still
works). The box adds two things in front (`/opt/parley-box/owner.sh`, from the
image's entry point, before any service):

* Ids the box must not run as are refused and nothing starts: it has to be a
  number from 1 to 65534, so never 0 (root). The reason is in `docker logs`.
* Existing data follows, once. The data folder records whose it is
  (`/opt/data/.parley-box-owner`, `uid:gid`; absent means 10000:10000). When that
  differs from the user the box now runs as, the recorded user's files — owner and
  group, in `/opt/data` and folders mounted inside it from the same disk — are given
  to the new one; files of anyone else are left alone, symlinks are not followed.
  The start log says how many (`docker logs <box> | grep parley-box`); later starts
  do nothing. Removing the two lines again moves the files back the same way.

Several people can each run a box on one machine this way: each their own ids,
data folder and ports (below, "Two boxes on one host").

## Developing against a box

Run a box on your own Parley checkout instead of the code baked into the image:

```
PARLEY_DEV_CHECKOUT=$HOME/code/parley \
  docker compose -f distributions/hermes-box/compose.yaml \
                 -f distributions/hermes-box/compose.dev.yaml up -d --no-build
```

[`compose.dev.yaml`](compose.dev.yaml) mounts the whole checkout read-only
over `/opt/parley`: proxy and server (`server.ts`, `proxy/`, the `src/`
modules it imports), the web build (`build/`, `styles/`, `assets/`, `sw.js`,
`manifest.json`), the Hermes plugin (`backends/hermes/plugin`, which
`/opt/data/plugins/parley` links to), `skills/` and the audio bridge's code.
One directory mount, so a rebuild that replaces `build/` and an editor that
saves by renaming stay visible (single-file mounts would keep the old file).
Two things stay the image's: `node_modules/` and `audio-bridge/.venv/`, copied
from the image into two volumes by a one-shot service on every `up`. The
checkout needs both directories to exist as mount points (`npm ci` and a host
venv create them; what is in them is hidden, not used). The launch scripts the
box runs are `/opt/parley-box/{service,settings}.sh`, outside the mount. Data,
Hermes and memory are untouched; add your usual `-f` overrides (ports, data).

| You changed | Then |
|---|---|
| web code (`src/`, `styles/`, `index.html`, `assets/`) | `npm run build` in the checkout; served on the next page load (reload past the service worker) |
| proxy (`server.ts`, `proxy/`, `src/` modules the proxy imports) | `docker exec <box> /command/s6-svc -r /run/service/parley-proxy` |
| audio bridge Python | `docker exec <box> /command/s6-svc -r /run/service/parley-audio` |
| Hermes plugin or `skills/` | `docker restart <box>` (~15 s). The gateway is the container's main program; the s6 `main-hermes` service is a placeholder, and restarting it does not restart the gateway |
| `package.json` dependencies, `audio-bridge/requirements.txt`, plugin `pip_dependencies`, the Dockerfile, `distributions/common/*.sh`, `rootfs/` | rebuild the image, then `up` again (the volumes are refreshed from the new image) |

Permissions: the box's services run as uid 10000 (`hermes`; or the user you set,
above), so everything in
the checkout must be world-readable (files `o+r`, directories `o+rx`). The
default umask (002/022) does that. A checkout written under `umask 077` is not
readable: `chmod -R o+rX` it. Never chown the checkout to 10000. Build on the
host as yourself; nothing in the container writes to the checkout. A `.env` in
the checkout is not read (the box sets `PARLEY_ENV_FILE`).

Back to the image: run `up -d --force-recreate --remove-orphans` without
`-f compose.dev.yaml`, then `docker volume rm <project>_parley-dev-node-modules
<project>_parley-dev-audio-venv`.

Tested 2026-12-27 on a rehearsal box with a throwaway clone: a web
string after `npm run build` (no restart), a proxy string after the proxy
restart, the audio bridge restart, and a plugin string after `docker restart`.

## How the images share Parley

The [shared Dockerfile](../common/Dockerfile) builds the web app and proxy
once in the `web` stage. The [standalone container](../parley/) and the
`hermes-box` target use that same output and the same service scripts. Each
installs the audio bridge with its own Python so the virtual environment
points to the correct interpreter. The box starts from the published Hermes
image to retain its gateway, plugin environment and s6 supervisor.

## What is inside

| Service (s6) | What it is | Listens on (127.0.0.1) |
|---|---|---|
| `main-hermes` (from the Hermes image) | the agent; also loads the Parley plugin, whose adapter Parley talks to | `PARLEY_PLATFORM_PORT` 8645; Hermes' API server `API_SERVER_PORT` 8642 |
| `parley-proxy` | the web app and its server | `PARLEY_BOX_PORT` 3001 (and `PARLEY_BOX_HOST`) |
| `parley-audio` | calls, dictation, meeting transcription | `PARLEY_AUDIO_PORT` 8643 |
| `memory-db` | PostgreSQL 18 + pgvector for memory | `PARLEY_MEMORY_DB_PORT` 8766 |
| `memory` (+ `memory-log`) | the memory server, Hindsight | `PARLEY_MEMORY_PORT` 8765 |
| `memory-embed` | the embedding proxy, when memory does not embed on the CPU (see "Choosing the embedding model") | `PARLEY_MEMORY_EMBED_PORT` 8767 |
| `memory-gpu` | llama.cpp for the GPU embedding option; parked otherwise | `PARLEY_MEMORY_GPU_PORT` 8768 |
| `memory-job` | runs a change of embedding model (download, re-index, swap); idle otherwise | — |
| `memory-watch` | memory health check every 15 min | — |
| `backup` | nightly encrypted backups, weekly thinning + check, backup health every 15 min | — |
| `dashboard` (from the Hermes image) | off unless `HERMES_DASHBOARD=1` | `HERMES_DASHBOARD_PORT` 9119 |

The base image is pinned: `nousresearch/hermes-agent:v1.0.7@sha256:23c880e7…`
(Dockerfile `HERMES_IMAGE`). Moving it is a deliberate change, tested together
with the memory pins below.

Everything the box keeps is in one volume, mounted at `/opt/data` (Hermes'
home): settings and keys (`.env`, `config.yaml`, `auth.json`), chats
(`state.db`), Parley's own data (`parley/`), memory (`memory/postgres`,
`hindsight/config.json`), logs (`logs/`).

## Memory

The agent remembers across conversations: after every turn the conversation
is saved to the memory server, which extracts facts from it with a language
model and indexes them; before the next turn the memories relevant to it are
recalled into the prompt. Settings › Memory has the knobs (recall size,
saving on/off), Settings › Health shows whether it works.

### Where each piece runs

```
Hermes (gateway)                       memory server (Hindsight 0.6.2)          memory-db
  hindsight plugin 2.0.0  ── recall/save ─▶  /v1/default/banks/box/...  ── SQL ─▶  PostgreSQL 18
  (memory.provider)                          reranking: in process, CPU            + pgvector
                                             embeddings: in process (CPU, default)
                                                  or ─▶ memory-embed ─▶ llama.cpp on the GPU
                                                                      ─▶ your embedding server
                                                                      ─▶ OpenAI / OpenRouter
  Parley plugin: /v1/llm  ◀── fact extraction (OpenAI chat API, token-gated) ──┘
        │
        └─ Hermes' auxiliary LLM client ─▶ the model the agent is connected to
```

* **Server**: `hindsight-api-slim` 0.6.2 in its own Python 3.12 environment
  (`/opt/hindsight/venv`, every package pinned in `distributions/hermes-box/hindsight/requirements.txt`),
  started through `memory/serve.py`, which splits a single over-long message
  (a pasted PDF) before extraction instead of overflowing the model (same
  patch as the reference install; the build runs its self-test).
* **Database**: PostgreSQL 18 + pgvector from the PostgreSQL project's apt
  repository (`trixie-pgdg`, key checked against its pinned fingerprint),
  run directly under s6 so it is supervised and shut down cleanly. Same major
  as the reference install (which uses `pg0-embedded`'s build; those binaries
  need Ubuntu 22.04's ICU 70 and do not run on the Debian 13 base), so a bank
  dumped there restores here. Exact versions: `/opt/hindsight/POSTGRES_VERSIONS`. Data
  in `/opt/data/memory/postgres`, a random password in `/opt/data/memory/db-password`.
* **Embeddings**: chosen at install (setup wizard › Memory; "Choosing the
  embedding model" below). By default on the CPU inside the server process
  (Hindsight's own `local` provider, sentence-transformers on CPU-only torch),
  the model baked into the image at a pinned revision — no download at first
  boot, nothing leaves the box. **Reranking** is always that, on the CPU.
  See "Resources" for the numbers.
* **Extraction LLM**: the agent's own model, through the Parley plugin's relay
  (`/v1/llm`, `backends/hermes/plugin/parley_route_llm.py`). Hindsight is
  configured once, with no provider of its own; when the model changes in the
  setup wizard, memory follows. Hermes stays the only user of its credentials —
  a ChatGPT sign-in is a single-consumer token family, and a second program
  refreshing it logs both out. Before a model is connected, memory is idle
  (there are no turns to save); the server starts without testing the model.
* **Client**: Hermes' `hindsight` memory provider, plugin 2.0.0 at the commit
  Hermes' own catalog pins, with **`hindsight-client` 0.10.1** (and
  `hindsight-embed` 1.3.0, used only by the provider's local-embedded mode).
  The gateway gets these from Hermes' dependency environment, which PM builds
  from the plugin's own `pyproject.toml` (`project.dependencies`) at first
  boot (`rootfs/opt/parley-box/plugin-deps.py`) — not from
  `/opt/parley-pydeps`, which only serves the box's own scripts (the hermes
  launcher resets PYTHONPATH). The plugin declares `hindsight-client>=0.10.1,<2`,
  which resolved to 1.3.3 on 2026-12-20; the image rewrites that declaration to
  exact pins (Dockerfile, `HINDSIGHT_CLIENT_VERSION`; the build fails if the
  rewrite does not parse back to them), and an existing box's environment is
  re-resolved at its next start because the plugin's files changed.
  Why 0.10.1: the client releases in lockstep with the server, but 0.6.2 (the
  server's own) lacks calls plugin 2.0.0 makes (`aretain_batch(operation_id=)`,
  `arecall(min_scores=)`, `aget_mental_model(detail=)`), so the plugin's floor
  0.10.1 is the oldest client that works with it; it is also what the
  reference install has run against server 0.6.2 since 2026-09. Checked against
  0.6.2's API: every field 0.10.1 (or 1.3.3) adds to a request is one the
  server ignores (its request models do not forbid extras), and every field
  those clients require in a response, 0.6.2 sends. **Verified in the gateway
  itself**: the Parley plugin reports the version and environment the gateway
  process resolves (`GET /v1/llm/status` → `memory_client`), and the health
  check's `client` line compares it with the pin (`PARLEY_HINDSIGHT_CLIENT_PIN`).
  First boot sets `memory.provider: hindsight` (once — a later choice sticks)
  and writes `/opt/data/hindsight/config.json` (bank `box`; a key you change
  stays changed; `observation_scopes: "combined"` is required with server 0.6.2,
  which rejects every save from plugin 2.0.0's default).

Why not Hermes' API server for extraction: each request there is a full agent
turn (system prompt and tools around Hindsight's prompt, `response_format`
dropped, an `api_server` session stored), and the memory provider would recall
into and save from those turns — memory extracting its own extraction prompts.

### Health

`memory-watch` checks every 15 minutes, Settings › Health › memory shows the
report and "Run" adds an end-to-end probe (save a code word into a scratch bank
and recall it; one small model call). Checks: server and database up; which
model extraction uses (none = idle); the relay's last model call; the bank's
recent saves (latest failed, or stuck waiting); saves the agent dropped
(`logs/errors.log`, `hindsight/unsent-retains/`); which model embeds and
whether its endpoint answers (`embeddings`), a change of model in progress or
failed; the memory client the gateway imports against the pin (`client`). When memory goes from
working to failing, the box sends one push notification.

By hand: `docker exec <box> /opt/hermes/.venv/bin/python /opt/parley-box/memory/health.py`.
Server log: `docker logs <box>` or `/opt/data/logs/memory/current`.

### Resources

Measured on a 12-thread Ryzen 5 5500U, 11 GB RAM, no GPU (2026-12-20, with a
stand-in model, so the times below exclude the model's own answer time):

| | |
|---|---|
| Embedding model | `BAAI/bge-small-en-v1.5` (384 dims; Hindsight's own default; English) |
| Reranker | `cross-encoder/ms-marco-MiniLM-L6-v2` |
| Embed 1 / 10 / 30 short facts (4 threads) | 17 / 85 / 232 ms |
| Rerank 100 candidates (4 threads) | 0.49 s |
| One save (retain), end to end minus the model | ~1.4 s |
| 20 saves at once | all done in 4.5 s |
| Recall (budget mid, 100 candidates) | 0.2–1.8 s; runs after the turn, not before the reply |
| Container RAM idle (everything: Hermes, Parley, memory) | 1.9 GB, of which the memory server 0.95 GB |
| Container RAM peak in the 20-save burst | 2.25 GB (memory server 1.25 GB) |
| First boot to memory + app ready / agent's Parley adapter up | 39 s / 60 s |
| Image size | 12.2 GB (8.84 GB without memory: +3.4 GB, mostly CPU torch and the server's dependencies) |

The models are baked (~220 MB) rather than downloaded at first boot: a box
must work offline from its first start, and the size is small next to the
server's own dependencies.

`PARLEY_MEMORY_THREADS` (default 4) caps the CPU threads embeddings and
reranking use, and the server runs at nice 10, so calls and dictation keep
priority. Database: 128 MB shared buffers, 40 connections.

### Choosing the embedding model

Memory turns every saved fact and every recall query into a vector; the model
that does it is chosen at install — the setup wizard's **Memory** step, after
Voice — and can be changed later in **Settings › Agent › Memory** (the model
in use, the bank's size, a change in progress with Cancel, and Change). The
step also shows, read-only, which model extracts facts: the chat model from
the model step ("Your chat model: ChatGPT · gpt-6-astra"); memory follows it.

The options are declared by the box's embedding tool
(`rootfs/opt/parley-box/memory/embeddings.py status`), the way the Voice step's
come from the audio bridge; the proxy only fronts it
(`proxy/parley/memoryEmbeddings.ts`; `GET /api/parley/memory/embeddings`,
`POST /api/parley/setup/memory`, `POST /api/parley/memory/embeddings/cancel`)
and adds the catalogue to the setup status document as `memory`. A box with
memory off has no Memory step.

| Option | Model | Stored as | Offered |
|---|---|---|---|
| On this computer (CPU) — default | `BAAI/bge-small-en-v1.5`, baked in, inside the memory server | 384 dims | always; recommended without a GPU |
| On this computer (GPU) | `Qwen/Qwen3-Embedding-4B-GGUF` Q6_K (rev `f4602530`, sha256 `7e7693eb…`), llama.cpp, shortened to 2000 dims (Matryoshka) and re-normalised — what the reference install runs | 2000 dims | only when the box can use an NVIDIA GPU; then recommended |
| An embedding server you already run | any OpenAI-compatible `/embeddings` (URL, optional key, model, optional dimensions) | what it returns, ≤ 2000 | always |
| A cloud key | OpenAI `text-embedding-3-small` (1536) or `-3-large` (asked for 2000); OpenRouter `qwen/qwen3-embedding-4b` (asked for 2000 — the same vectors as the GPU option) or `openai/text-embedding-3-small` | 1536 / 2000 | always; a key already saved in the box (`OPENAI_API_KEY`, `PARLEY_OPENAI_SPEECH_KEY`, `OPENROUTER_API_KEY`) is one tap, "Use the saved key" |

Every choice is checked before anything changes: the endpoint embeds a test
sentence and its vector length is read. More than 2000 dimensions is refused
with the reason (pgvector's HNSW index holds at most 2000, and the memory
server will not start beyond it): ask the server for fewer (the Dimensions
field sends OpenAI-style `dimensions`, and the answer is checked), or put a
router in front that truncates. Everything but the CPU option reaches the
memory server through **the box's embedding proxy** (`memory-embed`,
`embed_proxy.py`): it holds the provider key (the memory server never sees it;
the proxy is gated with the platform token), asks for `dimensions` where the
provider supports it, shortens Matryoshka vectors, re-normalises, retries a
batch text by text when one text is too long, and counts failures for the
health check. A choice is stored in `memory/embedding.json` (mode 600; a typed
key lives there, a saved key is referred to by its name). `HINDSIGHT_API_EMBEDDINGS_PROVIDER`
in box.env still wins over all of this; the step then says so and offers nothing.

**The GPU option is llama.cpp's own Vulkan build** (`b13040`, sha256-checked,
~100 MB in the image with the Vulkan loader), not CUDA. CUDA's build needs the
CUDA runtime beside it — about 840 MB compressed, ~2 GB unpacked, on every box
whether it has a GPU or not. Vulkan uses the NVIDIA driver the container
toolkit mounts. The box offers the option only when llama.cpp itself lists a
Vulkan device (`/dev/nvidia*` alone is not enough; the wizard says what is
missing). To give the box the GPU (the host needs the NVIDIA driver and the
NVIDIA Container Toolkit), in compose.yaml under the service:

```
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
```

(`docker run --gpus all` for a plain container.) The image sets
`NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics`: `graphics` is what makes
the toolkit mount the driver's Vulkan files. The model is **downloaded when the
option is chosen** (3.3 GB, resumable, progress in the step and in Settings,
checked against the pinned sha256 and deleted if it does not match) into
`memory/models/`, which backups leave out (a restored box downloads it again
when the option is chosen; until then the health check says the file is
missing). llama-server runs `--embeddings --pooling last -ngl 999 -c 4096
-ub 2048 --parallel 2` (`PARLEY_MEMORY_GPU_ARGS` adds flags): ~5 GB of VRAM.
The CPU-only build of llama.cpp would also run the 4B model — at ~4 texts/s
(reference measurement), far too slow; without a GPU the CPU option is the
right one.

**Changing the model when the bank has memories** re-indexes them. The step
asks first: "N memories will be re-indexed with the new model; this takes
about X" (X from the endpoint's measured speed, or 100/s CPU, 60/s GPU). The
change is then a job, `memory/embedding-job.json`, run by the `memory-job`
service — the browser can close, and a restart resumes it:

1. *download* (GPU only) — as above.
2. *starting* — the new endpoint answers with the expected dimensions.
3. *staging* — every memory unit and mental model is embedded again, from the
   same text the memory server embedded (a unit's text with its date and
   entity names, exactly as Hindsight's retain pipeline builds it — the image
   build checks this against the installed server's code — an observation's
   raw text, a mental model's name and content) into a side table
   `parley_embed_stage`, in batches, **while the memory server keeps serving
   recall and saves from the old vectors**. The table is the progress: a
   restart carries on where it stopped.
4. *swapping* — the memory server stops (a few seconds to a minute for a large
   bank); rows saved or changed since staging are caught up; **one
   transaction** drops the vector indexes, changes the column's dimension,
   fills it from the stage table, rebuilds the indexes (per bank, as the
   server made them) and records the model in `parley_box_embedding`; the
   choice file follows; the memory server starts on the new model.

This is the reference install's staged swap (`reembed-hindsight.py
--stage-table` + `hindsight-embedding-swap.sh`) made safe to run unattended: a
failure or a Cancel before the commit leaves memory exactly as it was (the
stage table is dropped); after the commit the marker in the database says
which model the vectors are, so a restart between the commit and the choice
file finishes the switch instead of starting the server on the wrong model.
Backups skip the stage table's data.

The box marks its own bank with the model in use while the bank is still
empty (the job loop, within a minute of the memory server creating its
tables), so its vectors are always of known origin. A bank with vectors and
no mark — brought in from another install, or a box from before marks — is of
**unknown origin even when its dimension matches**: two models can both make
384-dimension vectors in different spaces. Choosing the model in use then
asks to keep them (which marks them) or re-index.

A change that re-indexes or keeps an existing bank needs a confirmation the
box itself issued: the first request gets the question with a one-use token
(15 min, bound to the target's model, endpoint and key), and only a request
echoing it starts the job — nothing else can send the memories to a new
endpoint. A switch chosen on an empty bank turns into a re-index if memories
were saved before the swap (e.g. during the GPU model's download); the swap
refuses to commit with fewer vectors than it started with; a restart in the
middle of a swap waits for the database to say whether it committed (memory
stays paused until it can). Provider errors are shown and logged without the
key (or anything key-shaped), and a Base URL with user:password@ or a query
string is refused.

A bank brought in from another install (a restore) can hold vectors made by a
model the box does not know about. If its dimension matches the chosen model,
the step asks whether to **keep them as they are** (no re-index) or re-index;
otherwise it re-indexes. Until then Settings › Agent › Memory says the vectors
are not the model's in use. This is how the reference install moves into a
box without re-indexing 120,000 memories: restore its bank, choose "An
embedding server you already run" with its embedding router
(`http://127.0.0.1:8012/v1`, model `qwen3-embedding-4b`; 2000 dims), and keep
them.

How it was tested (backup, 2026-12-20, no GPU): option GPU not offered
(nothing visible); an own server returning 2560 dims refused; one honouring
`dimensions` with a key accepted at 2000; re-index CPU → own server (56
memories, recall the same before and after; 5 HNSW indexes rebuilt); recall
answered during staging; Cancel mid-staging (stage table dropped, old model
kept); the box restarted mid-staging (resumed, the first batch not redone); a
bank with no marker and a matching dimension kept as it was; the GPU path end
to end with `PARLEY_MEMORY_GPU_FAKE=1` and a 25 MB GGUF
(`CompendiumLabs/bge-small-en-v1.5-gguf` q4_k_m: `PARLEY_MEMORY_GPU_REPO`,
`_REVISION`, `_FILE`, `_SHA256`, `_SIZE`, `_ALIAS`, `_LABEL`, `_DIMS`,
`_POOLING=`) — download, checksum, llama.cpp (on the CPU), re-index, swap.
**Not verified: a real GPU** (Vulkan device listing, VRAM use, speed) and real
cloud keys. Test stand-ins: `distributions/hermes-box/test/fake_embeddings.py`; unit tests
`distributions/hermes-box/test/test_embeddings.py`.

### Turning it off

`PARLEY_BOX_MEMORY=off` in box.env: the memory services stay down and a fresh
box does not select the provider (on an existing box also set
`memory.provider` to empty in Settings or config.yaml).

### Upgrades

The server, database, plugin and client versions move together (the plugin
once sent a field the older server rejected, and every save was dropped for
two days). PostgreSQL's data directory is tied to its major version: a new
major needs a dump and restore (`pg_dump` from the old image, `psql` into the
new); the database service refuses to start on a mismatched directory instead
of damaging it. A different embedding model is a re-index, done by the box
(above).

## Backups

On by default, nothing to set up. Every night the box takes an encrypted
[restic](https://restic.net) snapshot of everything that is yours — all of
`/opt/data`: settings and keys (`.env`, `config.yaml`, `auth.json` sign-ins),
chats, memory, skills, cron, Parley's data including meeting recordings and
live-call frames. Settings › Storage › Backups shows when it last ran, how big
the backups are, and has Back up now, Download backup, Show recovery key and
the destinations. The tool is `/opt/parley-box/backup/backup.py`
(`docker exec <box> parley-box-backup status|run|health|…`); the proxy only
fronts it, and it never needs the agent.

**Where they are.** First inside the box's own volume
(`/opt/data/box-backup/repo`). That protects against mistakes and damaged
files, **not against losing the machine** — the UI says so until a destination
is added. Each destination gets a copy of every snapshot after each run
(`restic copy`, in a separate off-site phase — see Schedule):

* **A folder on this machine** (ideally another disk), bind-mounted at
  `/backup-folder`. In compose.yaml, under `volumes:`
  `- /srv/parley-backups:/backup-folder`, then `sudo chown 10000:10000 /srv/parley-backups`
  (the box's user; nothing to do for a folder of your own when the box runs as you) and restart. Settings shows whether one is mounted.
* **Any S3-compatible bucket** (AWS, Backblaze B2, Cloudflare R2, Wasabi,
  MinIO …): endpoint, bucket, optional folder and region, access key, secret.
  Checked when added with a cheap read (`restic cat config`; a wrong key, a
  missing bucket or an unreachable endpoint is reported at once), then the
  repository is created there. The keys are write-only: never shown again.
* **Google Drive, or any other [rclone](https://rclone.org) remote** (restic's
  rclone backend; the image carries rclone 1.76.1). Below, "Google Drive".

A destination *kind* is data in `backup.py` (`destination_kinds`, `dest_repo`,
`dest_env`; the UI renders its fields), so a new kind is an entry there plus its
validation, not a new screen.

You can also ask your agent to copy backups somewhere; nothing depends on it.

**Recovery key.** The restic password, made at first boot
(`/opt/data/box-backup/recovery-key`, 30 characters in 6 groups). The setup
wizard shows it once, with an "I saved it" confirmation; afterwards Settings ›
Storage › Show recovery key (asks first; `POST /api/parley/backup/recovery-key`
with the header `x-parley-intent: show-recovery-key` is the only route that
returns it). Next to Copy, Download saves
`parley-recovery-key-<box>-<date>.txt` (the key, what it is for, the restore
command below), made in the page from the key already shown: no route serves
the key as a file. **Without it no backup can be restored.** It is the password
of every copy, local and off-site; nothing uploads it anywhere. It, the S3
credentials (`destinations.json`, mode 600) and the rclone sign-ins
(`box-backup/rclone/rclone.conf`, below) live in the volume, so a restore brings
them back; they never appear in logs, status responses or file names.

**What a snapshot holds.** All of `/opt/data` except things that rebuild
themselves (constants `EXCLUDES` in backup.py):

| Excluded | Why |
|---|---|
| `box-backup/repo`, `box-backup/state` | the backups themselves, run state |
| `box-backup/rclone/` | rclone's live config, rewritten on every token refresh; a consistent copy goes into the snapshot instead (`dumps/rclone/rclone.conf`) |
| `cache/rclone` | rclone's cache |
| `installs/` | Hermes' plugin dependency environments (~1.5 GB), rebuilt from the image's lock at first boot |
| `cache/uv`, `cache/restic`, `cache/scratch`, `.cache/` | package / index / compile caches |
| `parley/speech-cache/` | read-aloud audio, made again on demand |
| `memory/models/` | the GPU embedding model (3.3 GB), downloaded again when chosen |
| `.disk_reserve` | Hermes' ballast file |
| live database files | replaced by consistent copies, below |

Models are baked into the image and never in the volume. Meeting audio and
live-call frames are included.

**Live databases** are never copied as files. Every SQLite database (found by
its header: `state.db`, `.hermes/parley.db`, `kanban.db`, `response_store.db`,
`cron/executions.db`, …) is copied with SQLite's online backup API through the
image's fixed library (`/usr/local/lib/libsqlite3.so.3.53.4`, built by the
Hermes base for the WAL-reset bug; the tool refuses anything older than
3.51.3) and checked with `PRAGMA quick_check`. The memory database is dumped
with `pg_dump --format=custom` from the box's own server. Both go to
`box-backup/dumps/` (with `MANIFEST.json`) and into the snapshot; the live
files (`*.db`, `-wal`, `-shm`, `memory/postgres`) are excluded. With memory
off and its server stopped, `memory/postgres` is taken as files instead. The
dump is taken under `memory/.swap.lock`, the lock a change of embedding model
holds from its swap until its choice file follows, and `memory/embedding.json`
+ `embedding-job.json` are copied beside it, so a snapshot never pairs the
vectors with another model's settings.

**Incomplete snapshots.** If a database cannot be copied (memory down, pg_dump
failing, a model swap holding the lock for 30 min, a SQLite copy failing), the
run still takes the snapshot (its files are worth having) but tags it
`incomplete`, says what is missing in `MANIFEST.json`, and reports the run as
failed. A restore of `latest` skips incomplete snapshots; naming one needs
`--allow-incomplete`. Retention never counts them: they are thinned to the
newest 3 on their own, so a week of failing nights cannot push the last good
snapshot out.

**Schedule.** The `backup` s6 service: every night at `PARLEY_BACKUP_TIME`
(default `03:30`) in `TZ` (an IANA name, default UTC; set both in box.env);
a box that has never backed up makes its first backup 5 minutes after it
starts; a night missed while the box was off runs on the next start. Weekly
(first run 7 days after the last): `restic forget --prune` keeping
**7 daily, 4 weekly, 6 monthly** of the complete snapshots, and
`restic check --read-data-subset=2%` — skipped to the next run while an
off-site copy is reading the repository.

**Off-site phase.** After the local snapshot, with the local lock released, the
run starts `backup.py offsite` as its own process under its own lock
(`box-backup/state/offsite.lock`): for each destination a `restic copy` of every
snapshot it lacks, retried twice (after 1 and 5 min) when the failure looks
transient (network, rate limit, 5xx, a stale lock) and not when it cannot change
(a revoked sign-in, a full Drive, a wrong key). Then, per destination, the same
retention weekly and `restic check --read-data-subset=1%` every 28 days. A
slow or failing destination never fails or delays the local backup, the next
run or a download; a second off-site phase while one runs answers busy (the
running one copies everything missing anyway). Per-destination status (last ok,
last error in plain words, size, duration, attempts, last check) is in
`box-backup/state/offsite.json`, and `docker exec <box> parley-box-backup offsite`
runs the phase by hand. Runs are nice 19 / idle I/O class,
restic is held to 2 threads (`PARLEY_BACKUP_THREADS`), one at a time (a lock;
Back up now while one runs says so), and nothing in a run blocks the agent: the
SQLite copies read under WAL, pg_dump takes an MVCC snapshot.
`PARLEY_BOX_BACKUPS=off` stops the schedule.

**Health.** Settings › Health › backup (same files as memory, refreshed every
15 min and after each run): FAIL when no backup succeeded in **26 h**, a
destination's last copy failed, the weekly check (or a destination's check)
found damage; WARN for an unsaved recovery key, files restic could not read, or
rclone failing to save a refreshed sign-in. Going to FAIL sends
one push ("Backups are failing"), not one every 15 minutes — only to
`PARLEY_PLATFORM_URL`, which the box's own scripts set (`env.sh`, and the
`parley-box-backup` wrapper); the tool run anywhere else sends none (it once
guessed `127.0.0.1:8645`, which on a host running another gateway is that
gateway).

**Download backup** gives one file, `parley-backup-YYYY-MM-DD.tar`: a README
plus `repo/`, the local encrypted restic repository with every snapshot (the
tool holds its run lock while it streams, so the copy is consistent). Keep it
and the recovery key in different places. If the export fails part-way the
connection is cut, so the browser reports a failed download rather than
saving a truncated file. The page first asks for a one-use, 60-second ticket
(`POST /api/parley/backup/download-ticket` with `x-parley-intent:
download-backup`) and downloads with it, so a link on another web site cannot
start a download.

**Who may ask.** Parley has no login: whoever reaches the proxy is its owner
(keep it on loopback or behind the tailnet). Within that, every state-changing
request from a browser must come from Parley's own page (Origin check, CSRF),
and the recovery key and the download need a same-origin request on top.

### Google Drive

Google Drive is one configuration of the **rclone** destination kind: any rclone
remote works the same way (OneDrive, Dropbox, SFTP, WebDAV …). The box never sees
a Google password: Google signs in on a computer with a browser and hands rclone
a token, which you give to the box.

**Connect it (owner steps).**

1. On any computer with a browser, install rclone (<https://rclone.org/install/>)
   and run:

   ```
   rclone authorize "drive" "eyJzY29wZSI6ImRyaXZlLmZpbGUifQ"
   ```

   The second argument is `{"scope":"drive.file"}` in base64: it asks Google for
   access **only to files rclone itself creates** (without it rclone asks for
   your whole Drive). A browser opens; sign in to the Google account that should
   hold the backups and allow access. The terminal then prints
   `Paste the following into your remote machine --->`, a block of text, and
   `<---End paste`.
2. In Parley: Settings › Storage › Backups › **Add Google Drive or another rclone
   remote**. Paste that block (the framing lines may stay) into *Sign-in*. Leave
   *Remote name* (`gdrive`) and *Folder on the remote* (`parley-box-backup`) as
   they are unless you want another folder. **Check and add**: the box asks
   rclone to list the remote (60 s limit), opens or creates the restic
   repository there (same chunker parameters as the local one), and starts the
   first copy. A problem is reported in plain words (sign-in refused, nothing
   reachable, a repository made with another recovery key).

   From a shell instead: save the block as `drive-signin.txt` and
   `docker exec -i <box> parley-box-backup dest-add --kind rclone --config-file - < drive-signin.txt`.
3. Or bring a whole rclone config (made with `rclone config` elsewhere, any
   backend): put it at `/opt/data/box-backup/rclone/rclone.conf` —
   `docker cp rclone.conf <box>:/opt/data/box-backup/rclone/rclone.conf` — and add
   it by name: `docker exec <box> parley-box-backup dest-add --kind rclone --remote <name> [--path <folder>]`
   (or leave *Sign-in* empty in Settings and type the name). The wrapper and
   every box start give the file to the box's user (600, directory 700). An
   encrypted rclone config is refused (the box would need its password at every
   run), as is a section with an option that runs a program (`ssh`, `*_command`).

The first copy of a large box takes a while (10.7 GB took 19 min in a rehearsal);
Settings shows "Copying now…" on the destination meanwhile, then "Copied … · size".

**What is stored where.**

| What | Where | In the backup? |
|---|---|---|
| the sign-in (token, client id/secret if any) | `box-backup/rclone/rclone.conf`, 600 | yes — a copy taken under the run, in the encrypted snapshot (like the S3 keys), so a box restored from a download, a folder or S3 can reach Drive again |
| which remote/folder | `box-backup/destinations.json` (no secrets for rclone) | yes |
| copy status | `box-backup/state/offsite.json` | no (run state) |
| the backups | `parley-box-backup/` in your Drive: restic's `config`, `keys/`, `index/`, `snapshots/`, `data/` — encrypted with the recovery key | — |

**Token refresh.** The access token lives an hour; rclone refreshes it and
**rewrites `rclone.conf`** (a temp file renamed over it, same mode). So the file
and its directory belong to the box's user and stay writable, every run uses that
file directly, and the snapshot never captures it half-written: the live
directory is excluded and the copy in the snapshot is read whole (a rename is
atomic; during the instant of rclone's swap the previous version is read from
`rclone.conf.old`). If rclone ever cannot save a refreshed token, the destination
shows a WARN. If Google stops accepting the sign-in (you revoked access, changed
the password with "sign out everywhere", or it went unused for six months), the
destination FAILs with "the remote did not accept the saved sign-in": run step 1
again and paste the new block into the same form with the same remote name and
folder — it replaces the sign-in, keeps the destination and its backups.

**Restore onto a new box from Drive.** The old box (and its copy of the sign-in)
is gone, so authenticate again, then restore with the recovery key:

```
rclone authorize "drive" "eyJzY29wZSI6ImRyaXZlLmZpbGUifQ"    # on a computer with a browser, SAME Google account
```

Make `rclone.conf` from what it printed (the token is the `{…}` JSON; if a
base64 block was printed, it decodes to `{"token":"{…}"}`):

```
[gdrive]
type = drive
scope = drive.file
token = {"access_token":"…","token_type":"Bearer","refresh_token":"…","expiry":"…"}
```

```
docker compose -p <project> -f distributions/hermes-box/compose.yaml create        # makes the empty volume
docker run --rm -it -v <project>_parley-box-data:/opt/data -v "$PWD/rclone.conf:/restore/rclone.conf:ro" \
  --entrypoint /usr/local/bin/parley-box-restore <image> \
  --from rclone:gdrive:parley-box-backup --rclone-config /restore/rclone.conf latest
docker compose -p <project> -f distributions/hermes-box/compose.yaml up -d
```

It needs the network (the default bridge is enough). The given config is copied
to a private writable file for the restore; afterwards the restored box keeps
the snapshot's rclone config with this fresh sign-in in place of the same-named
remote, so its Drive destination carries on. `--list` shows the snapshots there.

**Limits.**

* `drive.file`: rclone sees only files it created with this OAuth client. A
  backup folder uploaded through the Drive web page, or made by a different rclone
  client id, is invisible to the box (it would create a second
  `parley-box-backup`). Restoring with a sign-in from rclone's default client
  works because the folder was made by that same default client; if you set your
  own `client_id` when connecting, use it again for the restore.
* rclone's default client id is shared by every rclone user and rate-limited;
  copies are retried, but a large first copy can be slow. Your own Google Cloud
  OAuth client (`client_id`/`client_secret` in the section) avoids that — but
  while that client is in Google's "Testing" status its tokens expire after 7
  days; publish it first.
* Pruned packs go to Drive's trash (rclone's default) and count against your
  quota until Drive empties it (30 days).
* Planned: a Google sign-in in the app will supply the token directly (the seam
  is `rclone_section_from_token` / the `token` field of `dest-add`); until then,
  the `rclone authorize` paste above.

### Restore

Into an empty volume, from a box that is not running:

```
docker compose -p <project> -f distributions/hermes-box/compose.yaml down -v      # or a new project
docker compose -p <project> -f distributions/hermes-box/compose.yaml create        # makes the empty volume
tar -xf parley-backup-2026-12-20.tar
docker run --rm -it -v <project>_parley-box-data:/opt/data \
  -v "$PWD/parley-backup-2026-12-20:/restore:ro" \
  --entrypoint /usr/local/bin/parley-box-restore <image> --from /restore/repo latest
docker compose -p <project> -f distributions/hermes-box/compose.yaml up -d
```

It asks for the recovery key (or `--key-file FILE` / `-e PARLEY_RECOVERY_KEY`;
any case, spaces or dashes). `--from` also takes the `.tar` itself, a folder
destination (`/backup-folder/parley-box-backup`), an S3 repository
(`s3:https://host/bucket/parley-box-backup` with `-e AWS_ACCESS_KEY_ID -e
AWS_SECRET_ACCESS_KEY` and `--network host` for a local endpoint), or an rclone
remote (`rclone:gdrive:parley-box-backup` with `--rclone-config FILE`, below); without
`--from` it uses the volume's own repository. `--list` shows the snapshots
(and which are `complete` / `incomplete`); name one instead of `latest`
(`latest` = the newest complete one). `--in-place` restores over existing data after
moving it to `box-backup/before-restore-<time>/` (for "undo a mistake";
delete that folder once you are happy).

What it does: `restic restore <snapshot>:/opt/data`, puts each SQLite copy back
at its path, creates a fresh PostgreSQL cluster with the restored password and
`pg_restore`s the memory dump into it, removes the dumps, makes everything
owned by the box's user. At the next start the box rebuilds `installs/` (about
30 s, needs the package index) and carries on with the same recovery key and
destinations. Tested 2026-12-20 on backup (chats, a memory recall and a
meeting recording's bytes identical after restoring a downloaded backup, and
from an S3 destination, into a wiped box).

With plain restic on any computer: `restic -r parley-backup-…/repo restore
latest --target out` — files in `out/opt/data`; databases in
`out/opt/data/box-backup/dumps` (`sqlite/<path>` belongs at `<path>`;
`postgres/hindsight.dump` is for `pg_restore -d hindsight`).

### Wipe

* Everything: `docker compose -f distributions/hermes-box/compose.yaml down -v` (the in-volume
  backups go too — download one first, or have a destination).
* Memory only: stop the box, delete `memory/postgres` in the volume, start it.

## Two boxes on one host

For rehearsals. Host networking means every port must differ; the compose
project, container name and volume must too. Put the moved ports in a second
env file next to compose.yaml, e.g. `box2.env` (git and the image build
ignore every `*.env` file, and the web server serves only the app's public
files, so keys in it never end up in a commit, an image or a browser):

```
PARLEY_BOX_PORT=3101
PARLEY_AUDIO_PORT=8743
PARLEY_PLATFORM_PORT=8745
API_SERVER_PORT=8742
PARLEY_MEMORY_PORT=8865
PARLEY_MEMORY_DB_PORT=8866
PARLEY_MEMORY_EMBED_PORT=8867
PARLEY_MEMORY_GPU_PORT=8868
```

```
PARLEY_BOX_NAME=parley-box-2 PARLEY_BOX_IMAGE=parley-box PARLEY_BOX_ENV_FILE=box2.env \
  docker compose -p parleybox2 -f distributions/hermes-box/compose.yaml up -d
```

`-p` gives the second box its own volume (`parleybox2_parley-box-data`). Tear it
down with the same variables and `down -v`.
