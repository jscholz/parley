# Build from the repo root. Both Compose files select their target here.
# The box keeps its pinned gateway runtime and supervisor.
ARG HERMES_IMAGE=nousresearch/hermes-agent:v1.0.7@sha256:23c880e74ba785f7a6a39455a712bf2a1d4c798d63aa29034919a1464383c68f
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS node-base

FROM node-base AS web
WORKDIR /opt/parley
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund && npm cache clean --force
COPY scripts/build.mjs scripts/
COPY src/ src/
COPY proxy/ proxy/
COPY backends/claude-code/ backends/claude-code/
COPY server.ts index.html manifest.json sw.js ./
# The server runs from TypeScript over HTTP. Leave the optional in-process
# agent, bundled CLI server and browser build tools out of both runtimes.
RUN npm run build && npm prune --omit=dev --ignore-scripts --offline --no-audit --no-fund \
 && rm -rf scripts backends server.mjs node_modules/@anthropic-ai proxy/parley/__tests__
COPY styles/ styles/
COPY assets/ assets/
COPY audio-bridge/ audio-bridge/
COPY distributions/common/*.sh ./

FROM node-base AS parley
WORKDIR /opt/parley
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv git ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/* && install -d -o node -g node /data
COPY --from=web /opt/parley /opt/parley
RUN ./install-audio.sh
COPY distributions/parley/run.sh ./
ENV PARLEY_HOME=/data PARLEY_ENV_FILE=/data/parley.env HOST=0.0.0.0 PORT=3001
USER node
EXPOSE 3001
CMD ["./run.sh"]

FROM ${HERMES_IMAGE} AS hermes-box

USER root
WORKDIR /opt/parley

# The Parley plugin's extra Python packages (plugin.yaml pip_dependencies), for
# the box's own scripts that run Hermes' interpreter directly. NOT what the
# gateway uses: the hermes launcher resets PYTHONPATH, and Hermes runs plugin
# packages from its PM dependency environment, which first boot builds for the
# enabled plugins (rootfs/opt/parley-box/plugin-deps.py). Never install into
# Hermes' sealed environment itself. --no-deps: everything they need beyond
# themselves (cryptography, aiohttp, requests, PyYAML) is already in Hermes'
# environment, and a second copy here would shadow Hermes' pinned one.
RUN uv="$(find /opt/hermes/tools -maxdepth 3 -type f -name uv | head -1)" && test -x "$uv" \
 && "$uv" pip install --python /opt/hermes/.venv/bin/python --no-cache --no-deps \
      --target /opt/parley-pydeps "pywebpush>=2.0.0" "py-vapid>=1.9.0" "http-ece>=1.1.0" \
 && PYTHONPATH=/opt/parley-pydeps /opt/hermes/.venv/bin/python -c "import pywebpush, py_vapid, http_ece, yaml, cryptography, aiohttp, requests"
ENV PYTHONPATH=/opt/parley-pydeps

# ── Long-term memory (distributions/hermes-box/README.md, "Memory") ───────────────────────
# Versions move together; the reference install runs the same server and
# plugin: hindsight-api-slim 0.6.2, Hermes plugin 2.0.0 (the commit Hermes'
# own plugin catalog pins), hindsight-client 0.10.1. Database below.
#
# The client pin is enforced where the GATEWAY gets its packages: Hermes builds
# its plugin environment from the plugin's own pyproject.toml (PM reads
# project.dependencies), which asks for "hindsight-client>=0.10.1,<2" and so
# resolved to the newest client (1.3.3 on 2026-12-20). 0.10.1 is the oldest
# client the plugin accepts (its 2.0.0 calls need operation_id, min_scores,
# get_mental_model(detail=); 0.6.2, the server's own release, lacks them) and
# the one the reference install has run against server 0.6.2 since 2026-09.
# The plugin's declaration is rewritten to exact pins below; first boot builds
# the environment from it (plugin-deps.py), and the memory health check reports
# what the gateway itself imports.
ARG HINDSIGHT_PLUGIN_SHA=0aca9f80ec87237756c445ac27bf9e5affdc67fe
ARG HINDSIGHT_CLIENT_VERSION=0.10.1
ARG HINDSIGHT_EMBED_VERSION=1.3.0
ARG EMBED_MODEL=BAAI/bge-small-en-v1.5
ARG EMBED_REVISION=5c38ec7c405ec4b44b94cc5a9bb96e735b38267a
ARG RERANK_MODEL=cross-encoder/ms-marco-MiniLM-L6-v2
ARG RERANK_REVISION=233902d25c440f23af6f7d6e94d2946bac0bee0a

# The memory provider's client library, beside the Parley plugin's packages
# (same sealed-environment rule as above). hindsight-embed is only used by the
# provider's "local embedded" mode, but it is declared, and Hermes reports a
# provider with an undeclared-missing package as broken.
RUN uv="$(find /opt/hermes/tools -maxdepth 3 -type f -name uv | head -1)" && test -x "$uv" \
 && "$uv" pip install --python /opt/hermes/.venv/bin/python --no-cache --no-deps \
      --target /opt/parley-pydeps "hindsight-client==${HINDSIGHT_CLIENT_VERSION}" "hindsight-embed==${HINDSIGHT_EMBED_VERSION}" \
 && PYTHONPATH=/opt/parley-pydeps /opt/hermes/.venv/bin/python -c "import hindsight_client, hindsight_client_api, hindsight_embed, aiohttp_retry, dateutil"

# The provider plugin itself, from the pinned commit.
RUN mkdir -p /opt/hindsight/plugin \
 && curl -fsSL "https://codeload.github.com/vectorize-io/hindsight/tar.gz/${HINDSIGHT_PLUGIN_SHA}" \
    | tar -xz -C /opt/hindsight/plugin --strip-components=3 "hindsight-${HINDSIGHT_PLUGIN_SHA}/hindsight-integrations/hermes" \
 && grep -q '^version: 2.0.0' /opt/hindsight/plugin/plugin.yaml && test -f /opt/hindsight/plugin/__init__.py \
 && rm -rf /opt/hindsight/plugin/tests /opt/hindsight/plugin/docs \
 && sed -i -E -e "s/\"hindsight-client[^\"]*\"/\"hindsight-client==${HINDSIGHT_CLIENT_VERSION}\"/" \
      -e "s/\"hindsight-embed[^\"]*\"/\"hindsight-embed==${HINDSIGHT_EMBED_VERSION}\"/" /opt/hindsight/plugin/pyproject.toml \
 && /opt/hermes/.venv/bin/python -c "import tomllib, sys; d = tomllib.load(open('/opt/hindsight/plugin/pyproject.toml', 'rb'))['project']['dependencies']; \
      want = ['hindsight-client==${HINDSIGHT_CLIENT_VERSION}', 'hindsight-embed==${HINDSIGHT_EMBED_VERSION}']; \
      sys.exit(0 if d == want else f'plugin dependencies not pinned: {d}')"

# The memory server in its own Python (3.12, like the reference install) and
# environment, every package pinned (distributions/hermes-box/hindsight/requirements.txt; torch
# is the CPU-only build).
COPY distributions/hermes-box/hindsight/requirements.txt /opt/hindsight/requirements.txt
RUN uv="$(find /opt/hermes/tools -maxdepth 3 -type f -name uv | head -1)" && export UV_PYTHON_INSTALL_DIR=/opt/hindsight/python \
 && "$uv" python install --no-config 3.12.15 \
 && "$uv" venv --no-config --python "$("$uv" python find --no-config 3.12.15)" /opt/hindsight/venv \
 && "$uv" pip install --no-config --no-cache --no-deps --python /opt/hindsight/venv/bin/python \
      --index-url https://pypi.org/simple --extra-index-url https://download.pytorch.org/whl/cpu \
      --index-strategy unsafe-best-match -r /opt/hindsight/requirements.txt \
 && /opt/hindsight/venv/bin/python -c "import hindsight_api, sentence_transformers, torch; assert '+cpu' in torch.__version__"

# PostgreSQL 18 + pgvector from the PostgreSQL project's own apt repository
# (PGDG, trixie-pgdg): the same major as the reference install, so its memory
# bank can be dumped there and restored here. Not the build pg0-embedded ships
# (the reference install's): its binaries link Ubuntu 22.04's ICU 70 and do not
# run on this Debian 13 base. The repository key is checked against its pinned
# fingerprint before apt trusts it. No cluster from the package; the box makes
# its own under /opt/data and runs postgres directly under s6.
ARG PG_MAJOR=18
ARG PGDG_KEY_FPR=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8
RUN apt-get update && apt-get install -y --no-install-recommends git gnupg \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /tmp/pgdg.asc \
 && fpr="$(gpg --batch --show-keys --with-colons /tmp/pgdg.asc | awk -F: '/^fpr/ {print $10; exit}')" \
 && [ "$fpr" = "$PGDG_KEY_FPR" ] || { echo "PGDG key fingerprint mismatch: $fpr" >&2; exit 1; } \
 && gpg --batch --dearmor -o /usr/share/keyrings/pgdg.gpg /tmp/pgdg.asc && rm /tmp/pgdg.asc \
 && echo "deb [signed-by=/usr/share/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && mkdir -p /etc/postgresql-common \
 && echo 'create_main_cluster = false' > /etc/postgresql-common/createcluster.conf \
 && apt-get update && apt-get install -y --no-install-recommends "postgresql-${PG_MAJOR}" "postgresql-${PG_MAJOR}-pgvector" \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s "/usr/lib/postgresql/${PG_MAJOR}" /opt/hindsight/pgsql \
 && dpkg-query -W -f='${Package} ${Version}\n' "postgresql-${PG_MAJOR}" "postgresql-${PG_MAJOR}-pgvector" | tee /opt/hindsight/POSTGRES_VERSIONS \
 && /opt/hindsight/pgsql/bin/postgres --version | grep -q "PostgreSQL) ${PG_MAJOR}\." \
 && test -f "/usr/share/postgresql/${PG_MAJOR}/extension/vector.control"

# Embedding and reranking models, baked in at pinned revisions (no download at
# first boot; ~220 MB). See distributions/hermes-box/README.md for why these two.
COPY distributions/hermes-box/hindsight/fetch-models.py /opt/hindsight/fetch-models.py
RUN cd /opt/hindsight && HF_HOME=/tmp/hf HF_HUB_DISABLE_TELEMETRY=1 /opt/hindsight/venv/bin/python fetch-models.py embed "$EMBED_MODEL" "$EMBED_REVISION" /opt/hindsight/models/embed \
 && HF_HOME=/tmp/hf HF_HUB_DISABLE_TELEMETRY=1 /opt/hindsight/venv/bin/python fetch-models.py rerank "$RERANK_MODEL" "$RERANK_REVISION" /opt/hindsight/models/rerank \
 && rm -rf /tmp/hf && printf '%s@%s\n%s@%s\n' "$EMBED_MODEL" "$EMBED_REVISION" "$RERANK_MODEL" "$RERANK_REVISION" > /opt/hindsight/models/VERSIONS

# Backups (distributions/hermes-box/README.md, "Backups"): restic, pinned and checksum-verified
# (the sha256 is the release's SHA256SUMS line, whose signature by the restic
# release key CF8F 18F2 8445 7597 3F79 D4E1 91A6 868B D3F7 A907 was checked).
ARG RESTIC_VERSION=0.19.1
ARG RESTIC_SHA256=f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c
RUN curl -fsSL "https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_amd64.bz2" -o /tmp/restic.bz2 \
 && echo "${RESTIC_SHA256}  /tmp/restic.bz2" | sha256sum -c - \
 && /opt/hermes/.venv/bin/python -c "import bz2, shutil; shutil.copyfileobj(bz2.open('/tmp/restic.bz2'), open('/usr/local/bin/restic', 'wb'))" \
 && rm /tmp/restic.bz2 && chmod 0755 /usr/local/bin/restic \
 && /usr/local/bin/restic version | grep -q "^restic ${RESTIC_VERSION} "

# Off-site backups to Google Drive or any other rclone remote (distributions/hermes-box/README.md,
# "Backups › Google Drive"): restic's rclone backend runs `rclone serve restic --stdio`.
# The official static build, pinned and checksum-verified (the sha256 is the release's
# SHA256SUMS line, whose signature by the rclone release key FBF7 37EC E9F8 AB18 604B
# D2AC 9393 5E02 FF3B 54FA was checked). Debian's package is years older. ~85 MB.
# (Not RCLONE_*: rclone reads every RCLONE_<FLAG> variable as a flag, build args included.)
ARG RCLONEBIN_VERSION=1.76.1
ARG RCLONEBIN_SHA256=76e009a1d5d9325eeec3f9e0f6140c48f7b06a8cc66cec4d8ce8f1024ffa6c31
RUN curl -fsSL "https://github.com/rclone/rclone/releases/download/v${RCLONEBIN_VERSION}/rclone-v${RCLONEBIN_VERSION}-linux-amd64.zip" -o /tmp/rclone.zip \
 && echo "${RCLONEBIN_SHA256}  /tmp/rclone.zip" | sha256sum -c - \
 && /opt/hermes/.venv/bin/python -c "import zipfile, shutil; z = zipfile.ZipFile('/tmp/rclone.zip'); shutil.copyfileobj(z.open('rclone-v${RCLONEBIN_VERSION}-linux-amd64/rclone'), open('/usr/local/bin/rclone', 'wb'))" \
 && rm /tmp/rclone.zip && chmod 0755 /usr/local/bin/rclone \
 && /usr/local/bin/rclone version | grep -q "^rclone v${RCLONEBIN_VERSION}$"

# The GPU embedding option (distributions/hermes-box/README.md, Memory): llama.cpp's own Linux
# build with the Vulkan backend, pinned and checksum-verified, plus the Vulkan
# loader. ~100 MB. Vulkan rather than CUDA: the CUDA build needs the CUDA
# runtime beside it (~840 MB compressed, ~2 GB unpacked) on every box,
# GPU or not; Vulkan uses the NVIDIA driver the container toolkit mounts (with
# the `graphics` capability, set below). Without a GPU it lists no device, and
# the option is not offered. Only llama-server and its libraries are kept.
ARG LLAMA_CPP_TAG=b13040
ARG LLAMA_CPP_SHA256=e6c620757a8b2dca87356d082215153cd5517492f5cd405a184d9f1e3c1e0f16
RUN apt-get update && apt-get install -y --no-install-recommends libvulkan1 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL "https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_CPP_TAG}/llama-${LLAMA_CPP_TAG}-bin-ubuntu-vulkan-x64.tar.gz" -o /tmp/llama.tgz \
 && echo "${LLAMA_CPP_SHA256}  /tmp/llama.tgz" | sha256sum -c - \
 && mkdir -p /opt/llama.cpp \
 && tar -xzf /tmp/llama.tgz -C /opt/llama.cpp --strip-components=1 --wildcards "*/llama-server" "*/lib*.so*" \
 && rm /tmp/llama.tgz && echo "${LLAMA_CPP_TAG}" > /opt/llama.cpp/VERSION \
 && /opt/llama.cpp/llama-server --version 2>&1 | grep -q "build ${LLAMA_CPP_TAG#b}" \
 && /opt/llama.cpp/llama-server --list-devices >/dev/null 2>&1
ENV NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics

# PDF pages for the agent: the plugin's PDF rasterizer and the parley-pdf-rasterize
# skill shell out to pdftoppm, text extraction to pdftotext (poppler-utils).
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/* \
 && pdftoppm -v 2>&1 | grep -q poppler && pdftotext -v 2>&1 | grep -q poppler

# The s6 startup scripts source settings.sh before dropping privileges.
# Keep the app tree root-owned and store writable state under PARLEY_HOME.
COPY --from=web /opt/parley /opt/parley
COPY --chown=hermes:hermes backends/hermes/plugin/ backends/hermes/plugin/
COPY --chown=hermes:hermes skills/ skills/
RUN ./install-audio.sh

COPY distributions/hermes-box/rootfs/ /
# The image's own user, for owner.sh (which user the box runs as; README, "Run the box as
# your own user"): read at every start, when /etc/passwd may already carry other ids.
RUN install -d /etc/parley-box \
 && printf '%s:%s\n' "$(id -u hermes)" "$(id -g hermes)" > /etc/parley-box/build-owner
# The launch scripts also live outside /opt/parley, so a Parley checkout can be
# bind-mounted over /opt/parley for development (compose.dev.yaml).
RUN cp /opt/parley/service.sh /opt/parley/settings.sh /opt/parley-box/ \
 && chmod 0755 /etc/cont-init.d/03-parley-box \
      /etc/s6-overlay/s6-rc.d/*/run /etc/s6-overlay/s6-rc.d/*/finish \
      /opt/parley-box/*.sh /opt/parley-box/*.py /opt/parley-box/memory/*.sh /opt/parley-box/memory/*.py \
      /opt/parley-box/backup/*.py /usr/local/bin/parley-box-backup /usr/local/bin/parley-box-restore \
 && cd /opt/hindsight && /opt/hindsight/venv/bin/python /opt/parley-box/memory/serve.py --self-test \
 && /opt/hindsight/venv/bin/python /opt/parley-box/memory/embeddings.py self-test \
 && /opt/hermes/.venv/bin/python /opt/parley-box/backup/backup.py selftest

ENV PARLEY_HOME=/opt/data/parley \
    PARLEY_LLM_RELAY=1 \
    PARLEY_HEALTH_RUNNERS="memory=/opt/hermes/.venv/bin/python /opt/parley-box/memory/health.py;backup=/opt/hermes/.venv/bin/python /opt/parley-box/backup/backup.py health" \
    PARLEY_BACKUP_CMD="/opt/hermes/.venv/bin/python /opt/parley-box/backup/backup.py" \
    PARLEY_MEMORY_CMD="/opt/hindsight/venv/bin/python /opt/parley-box/memory/embeddings.py" \
    PARLEY_HINDSIGHT_CLIENT_PIN=${HINDSIGHT_CLIENT_VERSION}
EXPOSE 3001
# Hermes' entry point, behind one step that settles the box's user first (entrypoint.sh).
ENTRYPOINT ["/opt/parley-box/entrypoint.sh"]
CMD ["gateway", "run"]
