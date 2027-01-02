#!/bin/sh
# The box's entry point: settle which user the box runs as and who owns its data
# (owner.sh) before anything starts, then hand over to Hermes' own entry point
# unchanged. A refused user id stops here: no service has run, nothing was touched.
/opt/parley-box/owner.sh apply || exit $?
exec /opt/hermes/docker/entrypoint-dispatch.sh "$@"
