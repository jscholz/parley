# Parley + Hermes in one container ("Parley box").
#
# Layered on the published Hermes image, which already carries Python, Node,
# ffmpeg and the s6 supervisor. This adds the Parley proxy, the audio bridge
# and a first-boot step that wires the Parley plugin into a fresh Hermes home.
# Hermes itself is not modified.
#
#   docker compose -f docker/compose.yaml up -d --build
#
# Build context = the repository root.
ARG HERMES_IMAGE=nousresearch/hermes-agent:latest
FROM ${HERMES_IMAGE}

USER root
WORKDIR /opt/parley

# The Parley plugin's extra Python packages (plugin.yaml pip_dependencies).
# Hermes' own environment in this image is sealed against its lock file and
# reports "install out of sync" if anything is added to it, so they live in a
# side directory on PYTHONPATH instead. --no-deps: everything they need beyond
# themselves (cryptography, aiohttp, requests, PyYAML) is already in Hermes'
# environment, and a second copy here would shadow Hermes' pinned one.
RUN uv="$(find /opt/hermes/tools -maxdepth 3 -type f -name uv | head -1)" && test -x "$uv" \
 && "$uv" pip install --python /opt/hermes/.venv/bin/python --no-cache --no-deps \
      --target /opt/parley-pydeps "pywebpush>=2.0.0" "py-vapid>=1.9.0" "http-ece>=1.1.0" \
 && PYTHONPATH=/opt/parley-pydeps /opt/hermes/.venv/bin/python -c "import pywebpush, py_vapid, http_ece, yaml, cryptography, aiohttp, requests"
ENV PYTHONPATH=/opt/parley-pydeps

# Audio bridge (WebRTC + speech) in its own environment.
COPY audio-bridge/requirements.txt audio-bridge/requirements.txt
RUN python3 -m venv audio-bridge/.venv \
 && audio-bridge/.venv/bin/python -m pip install --no-cache-dir --upgrade pip \
 && audio-bridge/.venv/bin/python -m pip install --no-cache-dir -r audio-bridge/requirements.txt

# Node dependencies first, so source edits do not redo the install.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund && npm cache clean --force

COPY . .
RUN npm run build && chown -R hermes:hermes /opt/parley

COPY docker/rootfs/ /
RUN chmod 0755 /etc/cont-init.d/03-parley-box \
      /etc/s6-overlay/s6-rc.d/parley-proxy/run \
      /etc/s6-overlay/s6-rc.d/parley-audio/run \
      /opt/parley-box/*.sh /opt/parley-box/*.py

ENV PARLEY_HOME=/opt/data/parley
EXPOSE 3001
CMD ["gateway", "run"]
