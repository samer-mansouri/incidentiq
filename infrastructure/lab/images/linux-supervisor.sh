#!/usr/bin/env bash
set -euo pipefail

# Lightweight process supervisor for the disposable Debian lab container.
# Writes journald-shaped JSON lines (NOT systemd journald) to /var/log/incidentiq-linux/journal.jsonl
# matching services/infra-collector/src/adapters/linux.ts.

LOG_DIR="/var/log/incidentiq-linux"
LOG_FILE="${LOG_DIR}/journal.jsonl"
PID_FILE="/tmp/lab-worker.pid"
FAIL_TRIGGER="/tmp/trigger-failure"
HOST_NAME="${HOSTNAME:-incidentiq-lab-linux}"
UNIT_NAME="nginx.service"

mkdir -p "$LOG_DIR"
touch "$LOG_FILE"

write_journal_line() {
  local message="$1"
  local ts_us
  ts_us="$(date +%s%6N)"
  printf '{"__REALTIME_TIMESTAMP":"%s","_HOSTNAME":"%s","_SYSTEMD_UNIT":"%s","MESSAGE":"%s"}\n' \
    "$ts_us" "$HOST_NAME" "$UNIT_NAME" "$message" >>"$LOG_FILE"
}

start_worker() {
  (
    while true; do
      if [ -f "$FAIL_TRIGGER" ]; then
        rm -f "$FAIL_TRIGGER"
        exit 1
      fi
      sleep 2
    done
  ) &
  WORKER_PID=$!
  echo "$WORKER_PID" >"$PID_FILE"
  write_journal_line "Started ${UNIT_NAME} (supervised lab process)."
}

cleanup() {
  if [ -f "$PID_FILE" ]; then
    kill "$(cat "$PID_FILE")" 2>/dev/null || true
    rm -f "$PID_FILE"
  fi
  exit 0
}
trap cleanup TERM INT

start_worker

while true; do
  if ! wait "$WORKER_PID"; then
    write_journal_line "${UNIT_NAME}: Failed with result 'exit-code'."
    sleep 2
    start_worker
  fi
done
