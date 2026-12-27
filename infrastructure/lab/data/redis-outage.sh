#!/usr/bin/env bash
set -euo pipefail

# Stops and starts ONLY the separate lab session-cache Redis container (incidentiq-lab-redis-cache).
# Refuses to operate unless the container carries label incidentiq.lab=true.
# Usage: redis-outage.sh <stop|start|bounce>

ACTION="${1:-bounce}"
CONTAINER="${LAB_CONTAINER_PREFIX:-incidentiq}-lab-redis-cache"

LAB_LABEL="$(docker inspect -f '{{index .Config.Labels "incidentiq.lab"}}' "$CONTAINER" 2>/dev/null || true)"
if [ "$LAB_LABEL" != "true" ]; then
  echo "ERROR: ${CONTAINER} is missing or does not carry label incidentiq.lab=true; aborting." >&2
  exit 1
fi

case "$ACTION" in
  stop)
    docker stop "$CONTAINER" >/dev/null
    echo "OK: Stopped ${CONTAINER}."
    ;;
  start)
    docker start "$CONTAINER" >/dev/null
    echo "OK: Started ${CONTAINER}."
    ;;
  bounce)
    DURATION="${REDIS_OUTAGE_SECONDS:-10}"
    docker stop "$CONTAINER" >/dev/null
    echo "Stopped ${CONTAINER} for ${DURATION}s..."
    sleep "$DURATION"
    docker start "$CONTAINER" >/dev/null
    echo "OK: Restarted ${CONTAINER}."
    ;;
  *)
    echo "Usage: $0 <stop|start|bounce>" >&2
    exit 1
    ;;
esac
