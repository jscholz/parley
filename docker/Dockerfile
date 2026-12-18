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

# The Parley plugin's Python needs (plugin.yaml pip_dependencies) go into the
# image's Hermes environment at build time: the container has no installer at
# run time and /opt/hermes does not survive as writable state.
RUN uv="$(find /opt/hermes/tools -maxdepth 3 -type f -name uv | head -1)" && test -x "$uv" \
 && "$uv" pip install --python /opt/hermes/.venv/bin/python --no-cache \
      "pywebpush>=2.0.0" "py-vapid>=1.9.0" "pyyaml>=6.0" \
 && /opt/hermes/.venv/bin/python -c "import pywebpush, py_vapid, yaml"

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
