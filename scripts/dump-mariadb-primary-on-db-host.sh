#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  bash dump-mariadb-primary-on-db-host.sh --yes
  bash dump-mariadb-primary-on-db-host.sh --yes --allow-coordinate-change
  bash dump-mariadb-primary-on-db-host.sh --yes --scp-transfer --max-user marco --max-host 10.140.0.13 --max-dir /var/www/db-migration-mariadb-to-postgresql/backups/incoming
  bash dump-mariadb-primary-on-db-host.sh --yes --skip-transfer

Run this script on the MariaDB primary host, not on max.

What it does:
  1. Reads the local MariaDB database list from INFORMATION_SCHEMA.
  2. Records SHOW MASTER STATUS before dumping.
  3. Dumps every non-system database into its own SQL file.
  4. Records SHOW MASTER STATUS after dumping and refuses to continue if it changed,
     unless --allow-coordinate-change is explicitly used.
  5. Zips all SQL files plus replication-coordinate.sql.
  6. Serves the zip over temporary HTTP for max to pull over the GCP internal IP.
     HTTP is started in the background by default, so you do not need to wait at the terminal.

Important:
  - Put the website/application in maintenance mode before running this.
  - This script does not run FLUSH TABLES WITH READ LOCK.
  - If writes happen during the dump, the start/end binlog coordinates will differ and the script stops by default.
  - With --allow-coordinate-change, the zip uses the end coordinate and expects a follow-up repair on max.
  - The generated zip is meant for:
      bash scripts/mig.sh rebuild-replica -- --yes --source-dump <zip>

Options:
  --yes              Required. Confirms you already stopped application writes.
  --max-host X       max internal IP/host. Default: 10.140.0.13
  --max-user X       SSH user on max. Default: current user
  --max-dir X        Destination directory on max. Default: /var/www/db-migration-mariadb-to-postgresql/backups/incoming
  --work-dir X       Local work directory on db host. Default: /tmp/replica-dump-<timestamp>
  --defaults-file X  Optional MariaDB client defaults file.
  --allow-coordinate-change
                     Allow start/end SHOW MASTER STATUS to differ.
                     Uses the end coordinate in replication-coordinate.sql.
  --http-host X      HTTP bind host. Default: 10.140.0.2
  --http-port N      HTTP port. Default: 18080
  --http-ttl-seconds N
                     Seconds to keep background HTTP server alive. Default: 21600
  --http-foreground  Keep HTTP server in the foreground until Ctrl-C.
  --serve-http       Deprecated; HTTP serving is already the default.
  --scp-transfer     Use scp instead of temporary HTTP. Requires SSH key/auth to max.
  --skip-transfer    Create the zip only. Do not scp or serve HTTP.
EOF
}

confirm=""
max_host="10.140.0.13"
max_user="${USER:-marco}"
max_dir="/var/www/db-migration-mariadb-to-postgresql/backups/incoming"
work_dir=""
defaults_file=""
skip_transfer="false"
allow_coordinate_change="false"
serve_http="true"
http_host="10.140.0.2"
http_port="18080"
http_ttl_seconds=21600
http_foreground="false"
scp_transfer="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes)
      confirm="yes"
      shift
      ;;
    --max-host)
      max_host="${2:-}"
      [[ -n "${max_host}" ]] || { echo "--max-host requires a value" >&2; exit 2; }
      shift 2
      ;;
    --max-user)
      max_user="${2:-}"
      [[ -n "${max_user}" ]] || { echo "--max-user requires a value" >&2; exit 2; }
      shift 2
      ;;
    --max-dir)
      max_dir="${2:-}"
      [[ -n "${max_dir}" ]] || { echo "--max-dir requires a value" >&2; exit 2; }
      shift 2
      ;;
    --work-dir)
      work_dir="${2:-}"
      [[ -n "${work_dir}" ]] || { echo "--work-dir requires a value" >&2; exit 2; }
      shift 2
      ;;
    --defaults-file)
      defaults_file="${2:-}"
      [[ -n "${defaults_file}" ]] || { echo "--defaults-file requires a value" >&2; exit 2; }
      [[ -f "${defaults_file}" ]] || { echo "Defaults file not found: ${defaults_file}" >&2; exit 1; }
      shift 2
      ;;
    --allow-coordinate-change)
      allow_coordinate_change="true"
      shift
      ;;
    --serve-http)
      serve_http="true"
      skip_transfer="true"
      shift
      ;;
    --scp-transfer)
      scp_transfer="true"
      serve_http="false"
      shift
      ;;
    --http-host)
      http_host="${2:-}"
      [[ -n "${http_host}" ]] || { echo "--http-host requires a value" >&2; exit 2; }
      shift 2
      ;;
    --http-port)
      http_port="${2:-}"
      if [[ ! "${http_port}" =~ ^[0-9]+$ ]] || [[ "${http_port}" -eq 0 ]]; then
        echo "--http-port requires a positive integer" >&2
        exit 2
      fi
      shift 2
      ;;
    --http-ttl-seconds)
      http_ttl_seconds="${2:-}"
      if [[ ! "${http_ttl_seconds}" =~ ^[0-9]+$ ]] || [[ "${http_ttl_seconds}" -eq 0 ]]; then
        echo "--http-ttl-seconds requires a positive integer" >&2
        exit 2
      fi
      shift 2
      ;;
    --http-foreground)
      http_foreground="true"
      shift
      ;;
    --skip-transfer)
      skip_transfer="true"
      serve_http="false"
      shift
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

if [[ "${confirm}" != "yes" ]]; then
  echo "Refusing to dump without --yes." >&2
  echo "Put the website/application in maintenance mode first, then rerun with --yes." >&2
  exit 2
fi

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

require_cmd mariadb
require_cmd mariadb-dump
require_cmd zip
require_cmd sed

if [[ "${serve_http}" == "true" ]]; then
  require_cmd python3
fi

if [[ "${scp_transfer}" == "true" ]]; then
  require_cmd ssh
  require_cmd scp
fi

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
if [[ -z "${work_dir}" ]]; then
  work_dir="/tmp/replica-dump-${timestamp}"
fi

sql_dir="${work_dir}/databases"
manifest_file="${work_dir}/manifest.tsv"
coordinate_file="${work_dir}/replication-coordinate.sql"
zip_file="${work_dir}/mariadb-primary-per-db-${timestamp}.zip"

mkdir -p "${sql_dir}"
printf 'stage\tdatabase\tpath\tmessage\n' >"${manifest_file}"

mysql_args=()
if [[ -n "${defaults_file}" ]]; then
  mysql_args+=(--defaults-extra-file="${defaults_file}")
fi

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

write_http_handoff() {
  local pid="$1"
  local handoff_file="/tmp/replica-dump-latest.txt"
  local url="http://${http_host}:${http_port}/$(basename "${zip_file}")"

  cat >"${handoff_file}" <<EOF
zip_file=${zip_file}
url=${url}
pid=${pid}
work_dir=${work_dir}
max_download_path=${max_dir}/$(basename "${zip_file}")
created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

Run this on max:

  mkdir -p ${max_dir}
  curl -fL --output ${max_dir}/$(basename "${zip_file}") ${url}
  cd /var/www/db-migration-mariadb-to-postgresql
  bash scripts/mig.sh rebuild-replica -- --yes --source-dump ${max_dir}/$(basename "${zip_file}")
  bash scripts/mig.sh repair-replica

To stop the background HTTP server on db host:

  kill ${pid}
EOF

  log "HTTP handoff written: ${handoff_file}"
}

sql_quote_string() {
  printf "'%s'" "${1//\'/\'\'}"
}

safe_filename() {
  printf '%s' "$1" | sed 's#[/[:cntrl:]]#_#g'
}

read_master_status() {
  mariadb "${mysql_args[@]}" --batch --skip-column-names -e "SHOW MASTER STATUS" | awk -F '\t' 'NR == 1 { print $1 "\t" $2 }'
}

append_manifest() {
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" >>"${manifest_file}"
}

log "Work dir: ${work_dir}"
log "Destination on max: ${max_user}@${max_host}:${max_dir}"
log "Reading database list"

mapfile -t databases < <(
  mariadb "${mysql_args[@]}" --batch --skip-column-names -e "
    SELECT SCHEMA_NAME
    FROM INFORMATION_SCHEMA.SCHEMATA
    WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
    ORDER BY SCHEMA_NAME
  "
)

if [[ "${#databases[@]}" -eq 0 ]]; then
  echo "No non-system databases found." >&2
  exit 1
fi

log "Databases to dump: ${#databases[@]}"
printf '  %s\n' "${databases[@]}"

IFS=$'\t' read -r start_master_file start_master_pos <<<"$(read_master_status)"
if [[ -z "${start_master_file:-}" || -z "${start_master_pos:-}" ]]; then
  echo "Unable to read SHOW MASTER STATUS. Is binary logging enabled?" >&2
  exit 1
fi

log "Start coordinates: ${start_master_file}:${start_master_pos}"
{
  printf -- "-- CHANGE MASTER TO MASTER_LOG_FILE='%s', MASTER_LOG_POS=%s;\n" "${start_master_file}" "${start_master_pos}"
  printf -- "-- Dump created on db host at %s\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf -- "-- Initial coordinate before per-database dumps.\n"
} >"${coordinate_file}"
append_manifest "coordinate_start" "all" "${coordinate_file}" "master=${start_master_file}:${start_master_pos}"

dump_index=0
dump_start_epoch="$(date +%s)"

for database in "${databases[@]}"; do
  dump_index=$((dump_index + 1))
  output_file="${sql_dir}/$(safe_filename "${database}").sql"
  database_start_epoch="$(date +%s)"

  log "Dumping database (${dump_index}/${#databases[@]}): ${database} -> ${output_file}"
  if mariadb-dump "${mysql_args[@]}" \
    --databases "${database}" \
    --single-transaction \
    --skip-lock-tables \
    --routines \
    --triggers \
    --events \
    --hex-blob \
    --quick \
    --add-drop-database \
    --add-drop-table \
    --default-character-set=utf8mb4 \
    >"${output_file}"; then
    database_elapsed=$(( $(date +%s) - database_start_epoch ))
    append_manifest "dump_ok" "${database}" "${output_file}" "bytes=$(wc -c < "${output_file}") elapsed=${database_elapsed}s index=${dump_index}/${#databases[@]}"
  else
    database_elapsed=$(( $(date +%s) - database_start_epoch ))
    append_manifest "dump_failed" "${database}" "${output_file}" "elapsed=${database_elapsed}s index=${dump_index}/${#databases[@]}"
    echo "Dump failed for database: ${database}" >&2
    exit 1
  fi
done

dump_elapsed=$(( $(date +%s) - dump_start_epoch ))
IFS=$'\t' read -r end_master_file end_master_pos <<<"$(read_master_status)"

log "End coordinates: ${end_master_file}:${end_master_pos}"
append_manifest "coordinate_end" "all" "${coordinate_file}" "master=${end_master_file}:${end_master_pos} elapsed=${dump_elapsed}s"

if [[ "${start_master_file}" != "${end_master_file}" || "${start_master_pos}" != "${end_master_pos}" ]]; then
  if [[ "${allow_coordinate_change}" == "true" ]]; then
    cat >&2 <<EOF
WARNING: writes happened while dumping. Continuing because --allow-coordinate-change was specified.
Start: ${start_master_file}:${start_master_pos}
End:   ${end_master_file}:${end_master_pos}

The zip will use the END coordinate to avoid replaying writes that may already exist
inside later per-database dump files. You should run repair-replica on max after import.
EOF
    {
      printf -- "-- CHANGE MASTER TO MASTER_LOG_FILE='%s', MASTER_LOG_POS=%s;\n" "${end_master_file}" "${end_master_pos}"
      printf -- "-- Dump created on db host at %s\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      printf -- "-- WARNING: start/end coordinates differed; end coordinate was used by --allow-coordinate-change.\n"
      printf -- "-- Start coordinate was %s:%s\n" "${start_master_file}" "${start_master_pos}"
    } >"${coordinate_file}"
    append_manifest "coordinate_changed_allowed" "all" "${coordinate_file}" "start=${start_master_file}:${start_master_pos} end=${end_master_file}:${end_master_pos} policy=end-coordinate"
  else
  cat >&2 <<EOF
Writes happened while dumping, so the per-database dump set is not a single safe snapshot.
Start: ${start_master_file}:${start_master_pos}
End:   ${end_master_file}:${end_master_pos}

Keep the generated files for inspection if needed:
  ${work_dir}

Do not import this zip into max. Put the application into maintenance mode and rerun.
EOF
    exit 1
  fi
fi

log "Coordinates stayed stable; creating zip"
(
  cd "${work_dir}"
  zip -q -r "${zip_file}" replication-coordinate.sql manifest.tsv databases
)

log "Zip created: ${zip_file}"
log "Zip size: $(du -h "${zip_file}" | awk '{ print $1 }')"

if [[ "${serve_http}" == "true" ]]; then
    cat <<EOF

Temporary HTTP download is starting.

Run this on max:

  mkdir -p ${max_dir}
  curl -fL --output ${max_dir}/$(basename "${zip_file}") http://${http_host}:${http_port}/$(basename "${zip_file}")
  cd /var/www/db-migration-mariadb-to-postgresql
  bash scripts/mig.sh rebuild-replica -- --yes --source-dump ${max_dir}/$(basename "${zip_file}")
  bash scripts/mig.sh repair-replica

EOF
    log "Serving ${work_dir} at http://${http_host}:${http_port}/"
    cd "${work_dir}"
    if [[ "${http_foreground}" == "true" ]]; then
      echo "HTTP server is running in foreground. Press Ctrl-C after the download finishes."
      python3 -m http.server "${http_port}" --bind "${http_host}"
      exit 0
    fi

    http_log="${work_dir}/http-server.log"
    (
      sleep "${http_ttl_seconds}" &
      sleep_pid="$!"
      python3 -m http.server "${http_port}" --bind "${http_host}" >"${http_log}" 2>&1 &
      server_pid="$!"
      wait "${sleep_pid}" || true
      kill "${server_pid}" 2>/dev/null || true
    ) &
    http_wrapper_pid="$!"
    write_http_handoff "${http_wrapper_pid}"
    cat <<EOF
Background HTTP server started.
PID: ${http_wrapper_pid}
TTL: ${http_ttl_seconds} seconds
Log: ${http_log}
Handoff file: /tmp/replica-dump-latest.txt

You can leave this terminal now.
EOF
    exit 0
elif [[ "${scp_transfer}" == "true" ]]; then
  log "Creating destination directory on max"
  ssh "${max_user}@${max_host}" "mkdir -p '${max_dir}'"
  log "Transferring zip to max over internal IP"
  scp "${zip_file}" "${max_user}@${max_host}:${max_dir}/"
  log "Transferred to: ${max_user}@${max_host}:${max_dir}/$(basename "${zip_file}")"
else
  log "Transfer skipped."
fi

cat <<EOF

Next command to run on max:

  cd /var/www/db-migration-mariadb-to-postgresql
  bash scripts/mig.sh rebuild-replica -- --yes --source-dump ${max_dir}/$(basename "${zip_file}")
  bash scripts/mig.sh repair-replica

EOF
