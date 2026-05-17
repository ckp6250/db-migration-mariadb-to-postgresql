#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

usage() {
  cat <<'EOF'
Usage:
  bash scripts/rebuild-mariadb-replica.sh --yes --source-dump /path/to/primary-dump.sql
  bash scripts/rebuild-mariadb-replica.sh --yes --source-dump /path/to/primary-dump.sql.gz
  bash scripts/rebuild-mariadb-replica.sh --yes --source-dump /path/to/primary-dump.zip
  bash scripts/rebuild-mariadb-replica.sh --preflight --source-dump /path/to/primary-dump.zip
  bash scripts/rebuild-mariadb-replica.sh --estimate

What it does:
  1. Reads local replica connection settings from .env.
  2. Reads an already-transferred primary dump file from local disk.
  3. Extracts .zip or .gz input locally when needed.
  4. Parses MASTER_LOG_FILE and MASTER_LOG_POS from the dump.
  5. Stops and resets the local replica.
  6. Drops all non-system databases on the local replica.
  7. Imports the local dump into the local replica.
  8. Reconfigures replication to MARIADB_PRIMARY_HOST and starts the replica.
  9. Waits until SHOW REPLICA STATUS reports Seconds_Behind_Master=0.

Important:
  - This is destructive on the local replica only.
  - This script no longer connects to the primary to run mariadb-dump.
  - This script no longer runs FLUSH TABLES WITH READ LOCK.
  - The dump must be created on the database host with --master-data=2.
  - A .zip must contain exactly one .sql or .sql.gz file.
  - System databases are not dropped/imported as local application databases.

Options:
  --yes          Required. Confirms destructive local replica rebuild.
  --source-dump X
                 Required for --yes and --preflight. Local .sql, .sql.gz, or .zip path.
  --preflight    Checks the local replica and dump metadata. Does not drop or import data.
  --estimate     Prints the recommended database-host dump command. Does not connect to primary.
  --dump-dir X   Optional local extraction/work directory. Default: backups/mariadb-primary-rebuild-<timestamp>
  --dump-file X  Optional manifest path. Default: <dump-dir>/manifest.tsv
  --catch-up-timeout-seconds N
                 Optional. Seconds to wait for replica to catch up after START REPLICA. Default: 3600
  --catch-up-wait-seconds N
                 Optional. Seconds between replica catch-up checks. Default: 5
  --connection-timeout-seconds N
                 Optional. Seconds to wait for local replica connection checks. Default: 15
  --allow-remote-replica
                 Optional. Allows MARIADB_HOST to be a non-localhost address.
EOF
}

confirm=""
source_dump=""
dump_file=""
dump_dir=""
allow_remote_replica="false"
preflight="false"
estimate="false"
catch_up_timeout_seconds=3600
catch_up_wait_seconds=5
connection_timeout_seconds=15

while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes)
      confirm="yes"
      shift
      ;;
    --source-dump)
      source_dump="${2:-}"
      if [[ -z "${source_dump}" ]]; then
        echo "--source-dump requires a path" >&2
        exit 2
      fi
      shift 2
      ;;
    --preflight)
      preflight="true"
      shift
      ;;
    --estimate)
      estimate="true"
      shift
      ;;
    --dump-file)
      dump_file="${2:-}"
      if [[ -z "${dump_file}" ]]; then
        echo "--dump-file requires a path" >&2
        exit 2
      fi
      shift 2
      ;;
    --dump-dir)
      dump_dir="${2:-}"
      if [[ -z "${dump_dir}" ]]; then
        echo "--dump-dir requires a path" >&2
        exit 2
      fi
      shift 2
      ;;
    --catch-up-timeout-seconds)
      catch_up_timeout_seconds="${2:-}"
      if [[ ! "${catch_up_timeout_seconds}" =~ ^[0-9]+$ ]]; then
        echo "--catch-up-timeout-seconds requires a non-negative integer" >&2
        exit 2
      fi
      shift 2
      ;;
    --catch-up-wait-seconds)
      catch_up_wait_seconds="${2:-}"
      if [[ ! "${catch_up_wait_seconds}" =~ ^[0-9]+$ ]] || [[ "${catch_up_wait_seconds}" -eq 0 ]]; then
        echo "--catch-up-wait-seconds requires a positive integer" >&2
        exit 2
      fi
      shift 2
      ;;
    --connection-timeout-seconds)
      connection_timeout_seconds="${2:-}"
      if [[ ! "${connection_timeout_seconds}" =~ ^[0-9]+$ ]] || [[ "${connection_timeout_seconds}" -eq 0 ]]; then
        echo "--connection-timeout-seconds requires a positive integer" >&2
        exit 2
      fi
      shift 2
      ;;
    --allow-remote-replica)
      allow_remote_replica="true"
      shift
      ;;
    --global-read-lock-timeout-seconds|--progress-interval-seconds|--estimate-timeout-seconds|--allow-non-transactional-tables)
      echo "Ignoring deprecated option for local-dump rebuild: $1" >&2
      if [[ "${2:-}" =~ ^[0-9]+$ ]]; then
        shift 2
      else
        shift
      fi
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage
      exit 2
      ;;
  esac
done

show_dump_host_instructions() {
  cat <<'EOF'
Copy this script to the database host and run it there:

  scripts/dump-mariadb-primary-on-db-host.sh

Example on db host:

  bash dump-mariadb-primary-on-db-host.sh --yes

Default transfer target:

  marco@10.140.0.13:/var/www/db-migration-mariadb-to-postgresql/backups/incoming

The db-host script dumps every non-system database into an individual SQL file,
zips the set, and sends it back to max over the GCP internal IP.

EOF
}

if [[ "${estimate}" == "true" ]]; then
  show_dump_host_instructions
  exit 0
fi

if [[ "${confirm}" != "yes" && "${preflight}" != "true" ]]; then
  echo "Refusing to rebuild the local replica without --yes." >&2
  usage
  exit 2
fi

if [[ -z "${source_dump}" ]]; then
  echo "--source-dump is required for --yes and --preflight." >&2
  usage
  exit 2
fi

if [[ ! -f "${source_dump}" ]]; then
  echo "Source dump not found: ${source_dump}" >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  echo "Missing .env" >&2
  exit 1
fi

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

require_cmd mariadb
require_cmd sed
require_cmd grep
require_cmd timeout

set -a
# shellcheck disable=SC1091
source .env
set +a

: "${MARIADB_HOST:?Missing MARIADB_HOST in .env}"
: "${MARIADB_PORT:?Missing MARIADB_PORT in .env}"
: "${MARIADB_USER:?Missing MARIADB_USER in .env}"
: "${MARIADB_PASSWORD:?Missing MARIADB_PASSWORD in .env}"
: "${MARIADB_PRIMARY_HOST:?Missing MARIADB_PRIMARY_HOST in .env}"
: "${MARIADB_PRIMARY_PORT:?Missing MARIADB_PRIMARY_PORT in .env}"
: "${MARIADB_PRIMARY_USER:?Missing MARIADB_PRIMARY_USER in .env}"
: "${MARIADB_PRIMARY_PASSWORD:?Missing MARIADB_PRIMARY_PASSWORD in .env}"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p backups logs

if [[ -z "${dump_dir}" ]]; then
  dump_dir="backups/mariadb-primary-rebuild-${timestamp}"
fi

if [[ -z "${dump_file}" ]]; then
  dump_file="${dump_dir}/manifest.tsv"
fi

log_file="logs/rebuild-mariadb-replica-${timestamp}.log"
replica_defaults="$(mktemp)"
prepared_dump_file="${dump_dir}/source.sql"
coordinate_dump_file=""
combined_import_log="logs/rebuild-mariadb-replica-import-all-${timestamp}.log"
prepared_dump_files=()

cleanup() {
  rm -f "${replica_defaults}"
}
trap cleanup EXIT

write_defaults() {
  local file="$1"
  local host="$2"
  local port="$3"
  local user="$4"
  local password="$5"
  local escaped_password

  escaped_password="${password//\\/\\\\}"
  escaped_password="${escaped_password//\"/\\\"}"
  umask 077
  {
    echo "[client]"
    echo "host=${host}"
    echo "port=${port}"
    echo "user=${user}"
    echo "password=\"${escaped_password}\""
    echo "default-character-set=utf8mb4"
  } >"${file}"
}

sql_quote_string() {
  printf "'%s'" "${1//\'/\'\'}"
}

sql_quote_ident() {
  printf '`%s`' "${1//\`/\`\`}"
}

append_manifest() {
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" >>"${dump_file}"
}

format_bytes() {
  local bytes="$1"
  awk -v bytes="${bytes}" 'BEGIN {
    split("B KB MB GB TB PB", units, " ");
    value = bytes + 0;
    unit = 1;
    while (value >= 1024 && unit < 6) {
      value = value / 1024;
      unit++;
    }
    if (unit == 1) {
      printf "%.0f %s", value, units[unit];
    } else {
      printf "%.1f %s", value, units[unit];
    }
  }'
}

run_replica() {
  mariadb --defaults-extra-file="${replica_defaults}" "$@"
}

status_value() {
  local status_file="$1"
  local field="$2"

  awk -F ': ' -v field="${field}" '
    $1 ~ "^[[:space:]]*" field "$" {
      print $2;
      exit;
    }
  ' "${status_file}"
}

first_status_value() {
  local status_file="$1"
  shift

  local field
  local value

  for field in "$@"; do
    value="$(status_value "${status_file}" "${field}")"
    if [[ -n "${value}" ]]; then
      printf '%s' "${value}"
      return 0
    fi
  done

  return 1
}

wait_for_replica_catch_up() {
  local status_file="$1"
  local start_epoch
  local now_epoch
  local elapsed
  local io_running
  local sql_running
  local io_errno
  local sql_errno
  local seconds_behind

  start_epoch="$(date +%s)"

  while true; do
    run_replica -e "SHOW REPLICA STATUS\\G" >"${status_file}"

    io_running="$(first_status_value "${status_file}" Replica_IO_Running Slave_IO_Running || true)"
    sql_running="$(first_status_value "${status_file}" Replica_SQL_Running Slave_SQL_Running || true)"
    io_errno="$(status_value "${status_file}" Last_IO_Errno)"
    sql_errno="$(status_value "${status_file}" Last_SQL_Errno)"
    seconds_behind="$(status_value "${status_file}" Seconds_Behind_Master)"

    io_errno="${io_errno:-unknown}"
    sql_errno="${sql_errno:-unknown}"
    seconds_behind="${seconds_behind:-unknown}"

    log "Replica catch-up status: io=${io_running:-unknown} sql=${sql_running:-unknown} io_errno=${io_errno} sql_errno=${sql_errno} seconds_behind=${seconds_behind}"

    if [[ "${io_running}" != "Yes" || "${sql_running}" != "Yes" || "${io_errno}" != "0" || "${sql_errno}" != "0" ]]; then
      log "Replica is not healthy during catch-up. See ${status_file}."
      return 1
    fi

    if [[ "${seconds_behind}" == "0" ]]; then
      return 0
    fi

    now_epoch="$(date +%s)"
    elapsed=$((now_epoch - start_epoch))

    if [[ "${elapsed}" -ge "${catch_up_timeout_seconds}" ]]; then
      log "Timed out waiting for replica to catch up after ${elapsed}s. See ${status_file}."
      return 1
    fi

    sleep "${catch_up_wait_seconds}"
  done
}

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

is_localhost() {
  case "$1" in
    127.0.0.1|localhost|::1)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

prepare_source_dump() {
  local sql_entries
  local sql_entry
  local extract_dir
  local output_file
  local entry_index=0

  mkdir -p "${dump_dir}" "$(dirname "${dump_file}")"
  printf 'stage\tdatabase\tpath\tmessage\n' >"${dump_file}"

  case "${source_dump}" in
    *.sql)
      prepared_dump_file="${source_dump}"
      prepared_dump_files=("${prepared_dump_file}")
      ;;
    *.sql.gz)
      require_cmd gzip
      log "Extracting gzip source dump: ${source_dump} -> ${prepared_dump_file}"
      gzip -dc "${source_dump}" >"${prepared_dump_file}"
      prepared_dump_files=("${prepared_dump_file}")
      ;;
    *.zip)
      require_cmd unzip
      sql_entries="$(unzip -Z1 "${source_dump}" | grep -E '(\.sql|\.sql\.gz)$' || true)"
      if [[ -z "${sql_entries}" ]]; then
        echo "Zip file does not contain a .sql or .sql.gz dump: ${source_dump}" >&2
        exit 1
      fi
      extract_dir="${dump_dir}/extracted"
      mkdir -p "${extract_dir}"
      prepared_dump_files=()

      while IFS= read -r sql_entry; do
        if [[ "$(basename "${sql_entry}")" == "replication-coordinate.sql" ]]; then
          coordinate_dump_file="${extract_dir}/replication-coordinate.sql"
          log "Extracting replication coordinate file: ${source_dump}:${sql_entry} -> ${coordinate_dump_file}"
          unzip -p "${source_dump}" "${sql_entry}" >"${coordinate_dump_file}"
          continue
        fi

        entry_index=$((entry_index + 1))
        printf -v output_file '%s/%04d-%s' "${extract_dir}" "${entry_index}" "$(basename "${sql_entry%.gz}")"
        if [[ "${sql_entry}" == *.sql.gz ]]; then
          require_cmd gzip
          log "Extracting zipped gzip source dump: ${source_dump}:${sql_entry} -> ${output_file}"
          unzip -p "${source_dump}" "${sql_entry}" | gzip -dc >"${output_file}"
        else
          log "Extracting zipped source dump: ${source_dump}:${sql_entry} -> ${output_file}"
          unzip -p "${source_dump}" "${sql_entry}" >"${output_file}"
        fi
        prepared_dump_files+=("${output_file}")
      done <<<"${sql_entries}"
      ;;
    *)
      echo "Unsupported source dump extension. Use .sql, .sql.gz, or .zip: ${source_dump}" >&2
      exit 1
      ;;
  esac

  if [[ "${#prepared_dump_files[@]}" -eq 0 ]]; then
    echo "No importable SQL dump files were prepared from: ${source_dump}" >&2
    exit 1
  fi

  for prepared_dump_file in "${prepared_dump_files[@]}"; do
    if [[ ! -s "${prepared_dump_file}" ]]; then
      echo "Prepared dump is empty: ${prepared_dump_file}" >&2
      exit 1
    fi
    append_manifest "source_ready" "all" "${prepared_dump_file}" "bytes=$(wc -c < "${prepared_dump_file}") original=${source_dump}"
  done
}

parse_dump_coordinates() {
  local coordinates
  local coordinate_source="${coordinate_dump_file}"

  if [[ -z "${coordinate_source}" ]]; then
    coordinate_source="${prepared_dump_files[0]}"
  fi

  coordinates="$(
    sed -nE "s/^(-- )?CHANGE MASTER TO MASTER_LOG_FILE='([^']+)', MASTER_LOG_POS=([0-9]+).*/\2\t\3/p" "${coordinate_source}" | head -n 1
  )"
  IFS=$'\t' read -r master_log_file master_log_pos <<<"${coordinates}"

  if [[ -z "${master_log_file:-}" || -z "${master_log_pos:-}" ]]; then
    echo "Unable to parse MASTER_LOG_FILE/MASTER_LOG_POS from ${coordinate_source}" >&2
    echo "Create the dump with mariadb-dump --master-data=2." >&2
    exit 1
  fi
}

exec > >(tee -a "${log_file}") 2>&1

write_defaults "${replica_defaults}" "${MARIADB_HOST}" "${MARIADB_PORT}" "${MARIADB_USER}" "${MARIADB_PASSWORD}"

log "Replica: ${MARIADB_HOST}:${MARIADB_PORT}"
log "Primary replication target: ${MARIADB_PRIMARY_HOST}:${MARIADB_PRIMARY_PORT}"
log "Source dump: ${source_dump}"
log "Work dir: ${dump_dir}"
log "Manifest file: ${dump_file}"
log "Log file: ${log_file}"
log "Mode: local source dump only; no primary dump and no primary lock"

prepare_source_dump
parse_dump_coordinates
log "Dump coordinates: ${master_log_file}:${master_log_pos}"
prepared_total_bytes=0
for prepared_dump_file in "${prepared_dump_files[@]}"; do
  prepared_total_bytes=$((prepared_total_bytes + $(wc -c < "${prepared_dump_file}")))
done
log "Prepared dump files: ${#prepared_dump_files[@]}"
log "Prepared dump total size: $(format_bytes "${prepared_total_bytes}")"

replica_info_file="$(mktemp)"

log "Checking local replica connection, timeout=${connection_timeout_seconds}s"
if ! timeout "${connection_timeout_seconds}" mariadb --defaults-extra-file="${replica_defaults}" --batch --skip-column-names -e "SELECT @@hostname, @@server_id, @@read_only, @@log_bin, VERSION()" >"${replica_info_file}"; then
  rm -f "${replica_info_file}"
  echo "Replica connection check timed out or failed after ${connection_timeout_seconds}s." >&2
  exit 1
fi
IFS=$'\t' read -r REPLICA_HOSTNAME REPLICA_SERVER_ID REPLICA_READ_ONLY REPLICA_LOG_BIN REPLICA_VERSION <"${replica_info_file}"
log "Replica server: ${REPLICA_HOSTNAME} server_id=${REPLICA_SERVER_ID} read_only=${REPLICA_READ_ONLY} log_bin=${REPLICA_LOG_BIN} version=${REPLICA_VERSION}"
rm -f "${replica_info_file}"

if [[ "${allow_remote_replica}" != "true" ]] && ! is_localhost "${MARIADB_HOST}"; then
  echo "Refusing to continue: MARIADB_HOST=${MARIADB_HOST} is not localhost." >&2
  echo "This script is destructive. Use --allow-remote-replica only if you intentionally want to rebuild that remote replica." >&2
  exit 1
fi

if [[ "${REPLICA_READ_ONLY}" != "1" ]]; then
  echo "Refusing to continue: replica reports read_only=${REPLICA_READ_ONLY}; expected read_only=1 target." >&2
  exit 1
fi

if [[ "${preflight}" == "true" ]]; then
  log "Preflight completed. No replica reset, drop, import, or CHANGE MASTER was executed."
  exit 0
fi

log "Stopping and resetting local replica"
run_replica -e "STOP REPLICA" || true
run_replica -e "RESET REPLICA ALL"

log "Dropping non-system databases on local replica"
mapfile -t replica_databases < <(
  run_replica --batch --skip-column-names -e "
    SELECT SCHEMA_NAME
    FROM INFORMATION_SCHEMA.SCHEMATA
    WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
    ORDER BY SCHEMA_NAME
  "
)

for database in "${replica_databases[@]}"; do
  log "Dropping replica database: ${database}"
  run_replica -e "DROP DATABASE IF EXISTS $(sql_quote_ident "${database}")"
done

log "Importing prepared dump into local replica"
import_start_epoch="$(date +%s)"

for prepared_dump_file in "${prepared_dump_files[@]}"; do
  log "Importing prepared dump: ${prepared_dump_file}"
  if run_replica <"${prepared_dump_file}" >>"${combined_import_log}" 2>&1; then
    append_manifest "import_ok" "all" "${prepared_dump_file}" "log=${combined_import_log}"
  else
    import_elapsed=$(( $(date +%s) - import_start_epoch ))
    append_manifest "import_failed" "all" "${prepared_dump_file}" "elapsed=${import_elapsed}s log=${combined_import_log}"
    log "Import failed after ${import_elapsed}s on ${prepared_dump_file}. Replication was not configured or started. See ${combined_import_log}"
    exit 1
  fi
done

import_elapsed=$(( $(date +%s) - import_start_epoch ))
log "Import completed successfully; elapsed=${import_elapsed}s"

log "Configuring replication source"
run_replica -e "
  CHANGE MASTER TO
    MASTER_HOST=$(sql_quote_string "${MARIADB_PRIMARY_HOST}"),
    MASTER_PORT=${MARIADB_PRIMARY_PORT},
    MASTER_USER=$(sql_quote_string "${MARIADB_PRIMARY_USER}"),
    MASTER_PASSWORD=$(sql_quote_string "${MARIADB_PRIMARY_PASSWORD}"),
    MASTER_LOG_FILE=$(sql_quote_string "${master_log_file}"),
    MASTER_LOG_POS=${master_log_pos},
    MASTER_CONNECT_RETRY=10;
"

log "Starting replica"
run_replica -e "START REPLICA"

status_file="logs/rebuild-mariadb-replica-status-${timestamp}.txt"

log "Waiting for replica to catch up with primary"
if wait_for_replica_catch_up "${status_file}"; then
  log "Replica caught up with primary. Seconds_Behind_Master is 0 in ${status_file}."
else
  log "Replica did not catch up cleanly. See ${status_file}."
  exit 1
fi
