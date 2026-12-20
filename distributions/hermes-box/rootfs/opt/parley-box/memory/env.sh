#!/bin/sh
# Settings for the memory services (memory-db, memory, memory-watch). Sourced.
#
# Every HINDSIGHT_API_* value here is a default: set the same name in box.env
# to override it. The design is in distributions/hermes-box/README.md ("Memory").
. /opt/parley-box/env.sh

export PARLEY_MEMORY_DIR="${PARLEY_MEMORY_DIR:-$HOME_DIR/memory}"
export PARLEY_MEMORY_PORT="${PARLEY_MEMORY_PORT:-8765}"
export PARLEY_MEMORY_DB_PORT="${PARLEY_MEMORY_DB_PORT:-8766}"
export PARLEY_MEMORY_URL="http://127.0.0.1:${PARLEY_MEMORY_PORT}"
PGDATA="$PARLEY_MEMORY_DIR/postgres"
PGBIN=/opt/hindsight/pgsql/bin
export PGDATA PGBIN

# off = no memory server at all (the services park themselves; chat is unaffected).
memory_enabled() {
    case "${PARLEY_BOX_MEMORY:-on}" in 0|off|false|no|OFF|False|No) return 1 ;; esac
    return 0
}

db_password=""
[ -r "$PARLEY_MEMORY_DIR/db-password" ] && db_password="$(cat "$PARLEY_MEMORY_DIR/db-password")"
export HINDSIGHT_API_DATABASE_URL="${HINDSIGHT_API_DATABASE_URL:-postgresql://hindsight:${db_password}@127.0.0.1:${PARLEY_MEMORY_DB_PORT}/hindsight}"
export HINDSIGHT_API_HOST=127.0.0.1
export HINDSIGHT_API_PORT="$PARLEY_MEMORY_PORT"

# Extraction LLM = the agent's own model, through the Parley plugin's relay
# (backends/hermes/plugin/parley_route_llm.py). Nothing here names a provider:
# when the model changes in the setup wizard, memory follows. The relay is
# token-gated with the platform token the proxy already uses.
export HINDSIGHT_API_LLM_PROVIDER="${HINDSIGHT_API_LLM_PROVIDER:-openai}"
export HINDSIGHT_API_LLM_BASE_URL="${HINDSIGHT_API_LLM_BASE_URL:-${PARLEY_PLATFORM_URL}/v1/llm}"
export HINDSIGHT_API_LLM_API_KEY="${HINDSIGHT_API_LLM_API_KEY:-${PARLEY_PLATFORM_TOKEN:-unset}}"
export HINDSIGHT_API_LLM_MODEL="${HINDSIGHT_API_LLM_MODEL:-hermes-agent}"
# No test call at start: with no model connected yet the server must still come
# up (recall needs no LLM) instead of crash-looping.
export HINDSIGHT_API_SKIP_LLM_VERIFICATION="${HINDSIGHT_API_SKIP_LLM_VERIFICATION:-true}"
export HINDSIGHT_API_LLM_MAX_CONCURRENT="${HINDSIGHT_API_LLM_MAX_CONCURRENT:-2}"
export HINDSIGHT_API_LLM_MAX_RETRIES="${HINDSIGHT_API_LLM_MAX_RETRIES:-3}"
export HINDSIGHT_API_LLM_TIMEOUT="${HINDSIGHT_API_LLM_TIMEOUT:-300}"
# Extraction output is small; the 64000 default exceeds most hosted models' output cap.
export HINDSIGHT_API_RETAIN_MAX_COMPLETION_TOKENS="${HINDSIGHT_API_RETAIN_MAX_COMPLETION_TOKENS:-8192}"

# Embeddings: by default on the CPU, in the server's own process, from the model
# baked into the image (no download at boot, nothing leaves the box). The setup
# wizard's Memory step can choose another (embeddings.py; memory/run exports
# its choice) — unless box.env sets the provider itself, which then wins.
# Reranking always runs on the CPU here.
export PARLEY_MEMORY_EMBED_PORT="${PARLEY_MEMORY_EMBED_PORT:-8767}"
export PARLEY_MEMORY_GPU_PORT="${PARLEY_MEMORY_GPU_PORT:-8768}"
if [ -n "${HINDSIGHT_API_EMBEDDINGS_PROVIDER:-}" ] && [ -z "${PARLEY_EMBEDDINGS_FROM_ENV:-}" ]; then
    export PARLEY_EMBEDDINGS_FROM_ENV=1
fi
# Said explicitly either way: the default provider exported below must not read as
# "set in box.env" to a service that sources this file (embeddings.py job-loop).
export PARLEY_EMBEDDINGS_FROM_ENV="${PARLEY_EMBEDDINGS_FROM_ENV:-0}"
export HINDSIGHT_API_EMBEDDINGS_PROVIDER="${HINDSIGHT_API_EMBEDDINGS_PROVIDER:-local}"
export HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL="${HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL:-/opt/hindsight/models/embed}"
export HINDSIGHT_API_EMBEDDINGS_LOCAL_FORCE_CPU=true
export HINDSIGHT_API_RERANKER_PROVIDER="${HINDSIGHT_API_RERANKER_PROVIDER:-local}"
export HINDSIGHT_API_RERANKER_LOCAL_MODEL="${HINDSIGHT_API_RERANKER_LOCAL_MODEL:-/opt/hindsight/models/rerank}"
export HINDSIGHT_API_RERANKER_LOCAL_FORCE_CPU=true
export HINDSIGHT_API_RERANKER_MAX_CANDIDATES="${HINDSIGHT_API_RERANKER_MAX_CANDIDATES:-100}"
export HF_HOME=/opt/hindsight/hf HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1

# Bounded resources: a few CPU threads (calls and dictation share the box),
# small connection pools, few concurrent background tasks.
export OMP_NUM_THREADS="${PARLEY_MEMORY_THREADS:-4}" MKL_NUM_THREADS="${PARLEY_MEMORY_THREADS:-4}"
export TOKENIZERS_PARALLELISM=false MALLOC_ARENA_MAX=2
export HINDSIGHT_API_DB_POOL_MIN_SIZE="${HINDSIGHT_API_DB_POOL_MIN_SIZE:-2}"
export HINDSIGHT_API_DB_POOL_MAX_SIZE="${HINDSIGHT_API_DB_POOL_MAX_SIZE:-12}"
export HINDSIGHT_API_READ_DB_POOL_MIN_SIZE="${HINDSIGHT_API_READ_DB_POOL_MIN_SIZE:-1}"
export HINDSIGHT_API_READ_DB_POOL_MAX_SIZE="${HINDSIGHT_API_READ_DB_POOL_MAX_SIZE:-6}"
export HINDSIGHT_API_WORKER_MAX_SLOTS="${HINDSIGHT_API_WORKER_MAX_SLOTS:-4}"
export HINDSIGHT_API_RETAIN_MAX_CONCURRENT="${HINDSIGHT_API_RETAIN_MAX_CONCURRENT:-2}"
export HINDSIGHT_API_MCP_ENABLED="${HINDSIGHT_API_MCP_ENABLED:-false}"
export HINDSIGHT_API_LOG_LEVEL="${HINDSIGHT_API_LOG_LEVEL:-info}"
