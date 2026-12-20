# The Parley box

One container with everything Parley needs on a machine of its own: the Hermes
agent, the Parley web app and its voice service, and long-term memory. It runs
on a plain x86 Linux machine; no GPU is needed.

```
docker compose -f docker/compose.yaml up -d --build
open http://127.0.0.1:3001        # first run: connect a model in the browser
```

Nothing has to be configured beforehand. `docker/box.env` (copy
`box.env.example`) is only for handing someone a box that already has keys, or
for moving ports.

## What is inside

| Service (s6) | What it is | Listens on (127.0.0.1) |
|---|---|---|
| `main-hermes` (from the Hermes image) | the agent; also loads the Parley plugin, whose adapter Parley talks to | `PARLEY_PLATFORM_PORT` 8645; Hermes' API server `API_SERVER_PORT` 8642 |
| `parley-proxy` | the web app and its server | `PARLEY_BOX_PORT` 3001 (and `PARLEY_BOX_HOST`) |
| `parley-audio` | calls, dictation, meeting transcription | `PARLEY_AUDIO_PORT` 8643 |
| `memory-db` | PostgreSQL 18 + pgvector for memory | `PARLEY_MEMORY_DB_PORT` 8766 |
| `memory` (+ `memory-log`) | the memory server, Hindsight | `PARLEY_MEMORY_PORT` 8765 |
| `memory-watch` | memory health check every 15 min | — |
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
  (memory.provider)                          embeddings + reranking: in            + pgvector
                                             process, on the CPU
  Parley plugin: /v1/llm  ◀── fact extraction (OpenAI chat API, token-gated) ──┘
        │
        └─ Hermes' auxiliary LLM client ─▶ the model the agent is connected to
```

* **Server**: `hindsight-api-slim` 0.6.2 in its own Python 3.12 environment
  (`/opt/hindsight/venv`, every package pinned in `docker/hindsight/requirements.txt`),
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
* **Embeddings and reranking**: on the CPU inside the server process
  (Hindsight's own `local` providers, sentence-transformers on CPU-only torch),
  models baked into the image at pinned revisions — no download at first
  boot, nothing leaves the box. See "Models" for the numbers.
* **Extraction LLM**: the agent's own model, through the Parley plugin's relay
  (`/v1/llm`, `backends/hermes/plugin/parley_route_llm.py`). Hindsight is
  configured once, with no provider of its own; when the model changes in the
  setup wizard, memory follows. Hermes stays the only user of its credentials —
  a ChatGPT sign-in is a single-consumer token family, and a second program
  refreshing it logs both out. Before a model is connected, memory is idle
  (there are no turns to save); the server starts without testing the model.
* **Client**: Hermes' `hindsight` memory provider, plugin 2.0.0 at the commit
  Hermes' own catalog pins, with `hindsight-client` 0.10.1 beside the Parley
  plugin's packages in `/opt/parley-pydeps` (Hermes' own environment is sealed).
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
(`logs/errors.log`, `hindsight/unsent-retains/`). When memory goes from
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
of damaging it. A different embedding model means re-embedding: start over
with an empty `memory/` directory or re-import.

## Backup and wipe

Everything is in the volume (`<project>_parley-box-data`, e.g.
`parleybox_parley-box-data`).

* Back up (box stopped, so the database is consistent):
  `docker compose -f docker/compose.yaml stop` then
  `docker run --rm -v parleybox_parley-box-data:/data -v "$PWD":/out debian:trixie-slim tar -czf /out/parley-box-backup.tgz -C /data .`
* Restore: the same `tar -xzf` into an empty volume, then start the box.
* Memory only, live: `docker exec <box> sh -c '/opt/hindsight/pgsql/bin/pg_dump -h 127.0.0.1 -p ${PARLEY_MEMORY_DB_PORT:-8766} -U hindsight hindsight' > memory.sql`
  (password in `/opt/data/memory/db-password`, `PGPASSWORD=...`).
* Wipe everything: `docker compose -f docker/compose.yaml down -v`.
* Wipe memory only: stop the box, delete `memory/postgres` in the volume, start it.

## Two boxes on one host

For rehearsals. Host networking means every port must differ; the compose
project, container name and volume must too. Put the moved ports in a second
env file next to compose.yaml, e.g. `box2.env`:

```
PARLEY_BOX_PORT=3101
PARLEY_AUDIO_PORT=8743
PARLEY_PLATFORM_PORT=8745
API_SERVER_PORT=8742
PARLEY_MEMORY_PORT=8865
PARLEY_MEMORY_DB_PORT=8866
```

```
PARLEY_BOX_NAME=parley-box-2 PARLEY_BOX_IMAGE=parley-box PARLEY_BOX_ENV_FILE=box2.env \
  docker compose -p parleybox2 -f docker/compose.yaml up -d
```

`-p` gives the second box its own volume (`parleybox2_parley-box-data`). Tear it
down with the same variables and `down -v`.
