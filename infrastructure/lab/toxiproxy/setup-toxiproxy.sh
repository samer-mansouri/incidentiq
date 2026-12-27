#!/usr/bin/env bash
set -euo pipefail

# Configures Toxiproxy between sim-order and sim-payment.
# Supports Toxiproxy's real toxics only: latency, limit_data, timeout, slow_close (no packet loss).
# Point sim-order PAYMENT_SERVICE_URL=http://toxiproxy:14103 when exercising toxics.
# Usage: setup-toxiproxy.sh <init|latency|timeout|limit_data|slow_close|reset> [value]

API_URL="${TOXIPROXY_API_URL:-http://127.0.0.1:${TOXIPROXY_API_PORT:-8474}}"
PROXY_NAME="order_payment"
ACTION="${1:-init}"
VALUE="${2:-}"

ensure_proxy() {
  if ! curl -fsS "${API_URL}/proxies/${PROXY_NAME}" >/dev/null 2>&1; then
    curl -fsS -X POST "${API_URL}/proxies" \
      -H "Content-Type: application/json" \
      -d '{"name":"order_payment","listen":"0.0.0.0:14103","upstream":"sim-payment:4103","enabled":true}' >/dev/null
  fi
}

case "$ACTION" in
  init)
    ensure_proxy
    echo "OK: Proxy ${PROXY_NAME} listening on 0.0.0.0:14103 -> sim-payment:4103"
    ;;
  latency)
    ensure_proxy
    LAT="${VALUE:-500}"
    curl -fsS -X POST "${API_URL}/proxies/${PROXY_NAME}/toxics" \
      -H "Content-Type: application/json" \
      -d "{\"name\":\"lab_latency\",\"type\":\"latency\",\"stream\":\"downstream\",\"attributes\":{\"latency\":${LAT},\"jitter\":50}}" >/dev/null
    echo "OK: Applied latency toxic (${LAT}ms +/- 50ms) to ${PROXY_NAME}"
    ;;
  timeout)
    ensure_proxy
    TIMEOUT_MS="${VALUE:-2000}"
    curl -fsS -X POST "${API_URL}/proxies/${PROXY_NAME}/toxics" \
      -H "Content-Type: application/json" \
      -d "{\"name\":\"lab_timeout\",\"type\":\"timeout\",\"stream\":\"downstream\",\"attributes\":{\"timeout\":${TIMEOUT_MS}}}" >/dev/null
    echo "OK: Applied timeout toxic (${TIMEOUT_MS}ms) to ${PROXY_NAME}"
    ;;
  limit_data)
    ensure_proxy
    BYTES="${VALUE:-128}"
    curl -fsS -X POST "${API_URL}/proxies/${PROXY_NAME}/toxics" \
      -H "Content-Type: application/json" \
      -d "{\"name\":\"lab_limit_data\",\"type\":\"limit_data\",\"stream\":\"downstream\",\"attributes\":{\"bytes\":${BYTES}}}" >/dev/null
    echo "OK: Applied limit_data toxic (${BYTES} bytes) to ${PROXY_NAME}"
    ;;
  slow_close)
    ensure_proxy
    DELAY_MS="${VALUE:-2000}"
    curl -fsS -X POST "${API_URL}/proxies/${PROXY_NAME}/toxics" \
      -H "Content-Type: application/json" \
      -d "{\"name\":\"lab_slow_close\",\"type\":\"slow_close\",\"stream\":\"downstream\",\"attributes\":{\"delay\":${DELAY_MS}}}" >/dev/null
    echo "OK: Applied slow_close toxic (${DELAY_MS}ms) to ${PROXY_NAME}"
    ;;
  reset)
    curl -fsS -X POST "${API_URL}/reset" >/dev/null
    echo "OK: Cleared all toxics and re-enabled proxies."
    ;;
  *)
    echo "Usage: $0 <init|latency|timeout|limit_data|slow_close|reset> [value]" >&2
    exit 1
    ;;
esac
