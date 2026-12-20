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
  Hermes' own catalog pins. Its packages come from Hermes' dependency
  environment, which first boot builds for the enabled plugins
  (`rootfs/opt/parley-box/plugin-deps.py`): PM resolves the plugin's own
  declaration, which gave `hindsight-client` 1.3.3 on 2026-12-20, not the
  0.10.1 pinned in `/opt/parley-pydeps` (that copy only serves the box's own
  scripts; the hermes launcher resets PYTHONPATH).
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
(`restic copy`):

* **A folder on this machine** (ideally another disk), bind-mounted at
  `/backup-folder`. In compose.yaml, under `volumes:`
  `- /srv/parley-backups:/backup-folder`, then `sudo chown 10000:10000 /srv/parley-backups`
  (the box's user) and restart. Settings shows whether one is mounted.
* **Any S3-compatible bucket** (AWS, Backblaze B2, Cloudflare R2, Wasabi,
  MinIO …): endpoint, bucket, optional folder and region, access key, secret.
  Checked when added with a cheap read (`restic cat config`; a wrong key, a
  missing bucket or an unreachable endpoint is reported at once), then the
  repository is created there. The keys are write-only: never shown again.
* Google Drive comes with the Google sign-in work: a destination *kind* is data
  in `backup.py` (`destination_kinds`, `dest_repo`, `dest_env`; the UI renders
  its fields), so it is one more kind through restic's rclone backend.

You can also ask your agent to copy backups somewhere; nothing depends on it.

**Recovery key.** The restic password, made at first boot
(`/opt/data/box-backup/recovery-key`, 30 characters in 6 groups). The setup
wizard shows it once, with an "I saved it" confirmation; afterwards Settings ›
Storage › Show recovery key (asks first; `POST /api/parley/backup/recovery-key`
with the header `x-parley-intent: show-recovery-key` is the only route that
returns it). **Without it no backup can be restored.** It and the S3
credentials (`destinations.json`, mode 600) live in the volume, so a restore
brings them back; they never appear in logs, status responses or file names.

**What a snapshot holds.** All of `/opt/data` except things that rebuild
themselves (constants `EXCLUDES` in backup.py):

| Excluded | Why |
|---|---|
| `box-backup/repo`, `box-backup/state` | the backups themselves, run state |
| `installs/` | Hermes' plugin dependency environments (~1.5 GB), rebuilt from the image's lock at first boot |
| `cache/uv`, `cache/restic`, `cache/scratch`, `.cache/` | package / index / compile caches |
| `parley/speech-cache/` | read-aloud audio, made again on demand |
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
off and its server stopped, `memory/postgres` is taken as files instead.

**Schedule.** The `backup` s6 service: every night at `PARLEY_BACKUP_TIME`
(default `03:30`) in `TZ` (an IANA name, default UTC; set both in box.env);
a box that has never backed up makes its first backup 5 minutes after it
starts; a night missed while the box was off runs on the next start. Weekly
(first run 7 days after the last): `restic forget --prune` keeping
**7 daily, 4 weekly, 6 monthly** (also on each destination), and
`restic check --read-data-subset=2%`. Runs are nice 19 / idle I/O class,
restic is held to 2 threads (`PARLEY_BACKUP_THREADS`), one at a time (a lock;
Back up now while one runs says so), and nothing in a run blocks the agent: the
SQLite copies read under WAL, pg_dump takes an MVCC snapshot.
`PARLEY_BOX_BACKUPS=off` stops the schedule.

**Health.** Settings › Health › backup (same files as memory, refreshed every
15 min and after each run): FAIL when no backup succeeded in **26 h**, a
destination's last copy failed, or the weekly check found damage; WARN for
an unsaved recovery key or files restic could not read. Going to FAIL sends
one push ("Backups are failing"), not one every 15 minutes.

**Download backup** gives one file, `parley-backup-YYYY-MM-DD.tar`: a README
plus `repo/`, the local encrypted restic repository with every snapshot (the
tool holds its run lock while it streams, so the copy is consistent). Keep it
and the recovery key in different places.

### Restore

Into an empty volume, from a box that is not running:

```
docker compose -p <project> -f docker/compose.yaml down -v      # or a new project
docker compose -p <project> -f docker/compose.yaml create        # makes the empty volume
tar -xf parley-backup-2026-12-20.tar
docker run --rm -it -v <project>_parley-box-data:/opt/data \
  -v "$PWD/parley-backup-2026-12-20:/restore:ro" \
  --entrypoint /usr/local/bin/parley-box-restore <image> --from /restore/repo latest
docker compose -p <project> -f docker/compose.yaml up -d
```

It asks for the recovery key (or `--key-file FILE` / `-e PARLEY_RECOVERY_KEY`;
any case, spaces or dashes). `--from` also takes the `.tar` itself, a folder
destination (`/backup-folder/parley-box-backup`), or an S3 repository
(`s3:https://host/bucket/parley-box-backup` with `-e AWS_ACCESS_KEY_ID -e
AWS_SECRET_ACCESS_KEY` and `--network host` for a local endpoint); without
`--from` it uses the volume's own repository. `--list` shows the snapshots;
name one instead of `latest`. `--in-place` restores over existing data after
moving it to `box-backup/before-restore-<time>/` (for "undo a mistake";
delete that folder once you are happy).

What it does: `restic restore <snapshot>:/opt/data`, puts each SQLite copy back
at its path, creates a fresh PostgreSQL cluster with the restored password and
`pg_restore`s the memory dump into it, removes the dumps, makes everything
owned by the box's user. At the next start the box rebuilds `installs/` (about
30 s, needs the package index) and carries on with the same recovery key and
destinations. Tested 2026-12-20 on redacted (chats, a memory recall and a
meeting recording's bytes identical after restoring a downloaded backup, and
from an S3 destination, into a wiped box).

With plain restic on any computer: `restic -r parley-backup-…/repo restore
latest --target out` — files in `out/opt/data`; databases in
`out/opt/data/box-backup/dumps` (`sqlite/<path>` belongs at `<path>`;
`postgres/hindsight.dump` is for `pg_restore -d hindsight`).

### Wipe

* Everything: `docker compose -f docker/compose.yaml down -v` (the in-volume
  backups go too — download one first, or have a destination).
* Memory only: stop the box, delete `memory/postgres` in the volume, start it.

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
