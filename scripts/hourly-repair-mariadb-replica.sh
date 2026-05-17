#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

session_name="mariadb_replica_repair"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
log_dir="logs"
log_file="${log_dir}/mariadb-replica-hourly-${timestamp}.log"

mkdir -p "${log_dir}"

log() {
  echo "[$(date -Is)] $*" | tee -a "${log_file}"
}

if ! command -v node >/dev/null 2>&1; then
  log "Missing required command: node"
  exit 127
fi

if ! command -v tmux >/dev/null 2>&1; then
  log "Missing required command: tmux"
  exit 127
fi

log "Checking MariaDB replica health."

if node scripts/repair-mariadb-replica.js --all --check 2>&1 | tee -a "${log_file}"; then
  log "Replica is healthy. No repair started."
  exit 0
fi

status=$?
log "Replica check failed with status ${status}."

if tmux has-session -t "${session_name}" 2>/dev/null; then
  log "Repair session already running: ${session_name}. Skipping this hourly run."
  exit 0
fi

log "Starting existing repair workflow in tmux."
bash scripts/mig.sh repair-replica 2>&1 | tee -a "${log_file}"
