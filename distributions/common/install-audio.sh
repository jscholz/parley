#!/bin/sh
set -eu
unset PYTHONPATH
python3 -m venv audio-bridge/.venv
audio-bridge/.venv/bin/python -m pip install --no-cache-dir --upgrade pip
audio-bridge/.venv/bin/python -m pip install --no-cache-dir -r audio-bridge/requirements.txt
