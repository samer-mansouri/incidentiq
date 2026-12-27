#!/usr/bin/env bash
set -euo pipefail

# Sends healthy and failing requests through incidentiq-lab-nginx so nginx emits
# collector-compatible JSON access logs and connect() failed error logs.

NGINX_URL="${LAB_NGINX_URL:-http://127.0.0.1:${LAB_NGINX_PORT:-4180}}"
COLLECTOR_URL="${COLLECTOR_URL:-http://127.0.0.1:4330}"

for _ in 1 2 3 4 5; do
  curl -fsS "${NGINX_URL}/health" >/dev/null || true
done
for _ in 1 2 3; do
  curl -sS -o /dev/null -w "%{http_code}\n" "${NGINX_URL}/lab/upstream-error" >/dev/null || true
done

echo "Recent lab nginx logs:"
docker exec "${LAB_CONTAINER_PREFIX:-incidentiq}-lab-nginx" sh -ec 'tail -n 10 /var/log/nginx/lab-access.log; echo "---"; tail -n 10 /var/log/nginx/lab-error.log'

if [ -n "${COLLECTOR_INBOUND_TOKEN:-}" ]; then
  docker exec "${LAB_CONTAINER_PREFIX:-incidentiq}-lab-nginx" sh -ec 'cat /var/log/nginx/lab-access.log; cat /var/log/nginx/lab-error.log' \
    | tail -n 50 \
    | curl -fsS -X POST "${COLLECTOR_URL%/}/v1/nginx" \
      -H "Authorization: Bearer ${COLLECTOR_INBOUND_TOKEN}" \
      -H "Content-Type: text/plain" \
      --data-binary @- >/dev/null
  echo "OK: Posted nginx log tail to ${COLLECTOR_URL%/}/v1/nginx"
fi
