#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

usage() {
  cat <<'EOF'
Usage:
  bash scripts/mig.sh start <database> [-- <extra migrate args...>]
  bash scripts/mig.sh start-all <database> [-- <extra migrate-all args...>]
  bash scripts/mig.sh start-data <database> [-- <extra migrate args...>]
  bash scripts/mig.sh attach <database>
  bash scripts/mig.sh attach-all <database>
  bash scripts/mig.sh attach-data <database>
  bash scripts/mig.sh status <database>
  bash scripts/mig.sh status-all <database>
  bash scripts/mig.sh status-data <database>
  bash scripts/mig.sh progress <database>
  bash scripts/mig.sh progress-all <database>
  bash scripts/mig.sh progress-data <database>
  bash scripts/mig.sh stop <database>
  bash scripts/mig.sh stop-all <database>
  bash scripts/mig.sh stop-data <database>
  bash scripts/mig.sh kill <database>
  bash scripts/mig.sh kill-all <database>
  bash scripts/mig.sh kill-data <database>
  bash scripts/mig.sh logs <database>
  bash scripts/mig.sh logs-all <database>
  bash scripts/mig.sh logs-data <database>
  bash scripts/mig.sh dump-schema <database>
  bash scripts/mig.sh dump-full <database>
  bash scripts/mig.sh restore <database> <dump.sql>
  bash scripts/mig.sh import-fdw <database>
  bash scripts/mig.sh repair-replica [-- <extra repair args...>]
  bash scripts/hourly-repair-mariadb-replica.sh
  bash scripts/mig.sh estimate-rebuild-replica
  bash scripts/mig.sh rebuild-replica -- --yes --source-dump /path/to/all-databases.zip [extra rebuild args...]
  bash scripts/mig.sh attach-replica
  bash scripts/mig.sh attach-rebuild-replica
  bash scripts/mig.sh status-replica
  bash scripts/mig.sh status-rebuild-replica
  bash scripts/mig.sh progress-replica
  bash scripts/mig.sh progress-rebuild-replica
  bash scripts/mig.sh stop-replica
  bash scripts/mig.sh stop-rebuild-replica
  bash scripts/mig.sh logs-replica
  bash scripts/mig.sh logs-rebuild-replica

Notes:
  - This runs `node src/index.js migrate` inside tmux so SSH disconnects won't kill the job.
  - `start-all` runs `node src/index.js migrate-all` (tables + views + routines + triggers + foreign keys).
  - `start-data` runs `node src/index.js migrate --data-only` and only reloads table rows.
  - Defaults: --copy --no-count-total-rows --batch-size 10000
  - Output is appended to logs/(migrate|migrate-all)-<database>-<timestamp>.log
  - On success, a success copy is written to logs/(migrate|migrate-all)-<database>-sucess-<timestamp>.log
  - Success copies include source/target object count comparisons.
  - On failure, an error copy is written to logs/(migrate|migrate-all)-<database>-error-<timestamp>.log
  - dump-schema runs pg_dump --schema-only with --create/--clean/--if-exists.
  - dump-full runs pg_dump with schema and data, plus --create/--clean/--if-exists.
  - restore runs psql against POSTGRES_MAINTENANCE_DATABASE so dumps with CREATE DATABASE can recreate the target.
  - import-fdw mounts MariaDB base tables in schema mariadb and source views in schema mariadb_views.
  - repair-replica repairs the whole MariaDB replica and waits until Seconds_Behind is 0.
  - hourly-repair-mariadb-replica.sh is cron-safe: check first, repair only when needed, skip if repair is already running.
  - estimate-rebuild-replica prints the command template to run on the database host.
  - rebuild-replica destructively rebuilds the local MariaDB replica from an already-transferred local dump.

Examples:
  bash scripts/mig.sh start 11259700
  bash scripts/mig.sh start-all 11259700
  bash scripts/mig.sh start-data 11259700
  bash scripts/mig.sh start 11259700 -- --schema public --batch-delay-ms 25
  bash scripts/mig.sh start-all 11259700 -- --schema public --foreign-keys
  bash scripts/mig.sh attach 11259700
  bash scripts/mig.sh attach-all 11259700
  bash scripts/mig.sh stop 11259700
  bash scripts/mig.sh dump-schema 11259700
  bash scripts/mig.sh dump-full 11259700
  bash scripts/mig.sh restore 11259700 backups/postgres-11259700-full-20260501T080000Z.sql
  bash scripts/mig.sh import-fdw 11259700
  bash scripts/mig.sh repair-replica
  bash scripts/mig.sh estimate-rebuild-replica
  bash scripts/mig.sh rebuild-replica -- --yes --source-dump /path/to/all-databases.zip
EOF
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

require_cmd tmux
require_cmd node

cmd="${1:-}"
db="${2:-}"
no_database_commands=" repair-replica estimate-rebuild-replica rebuild-replica attach-replica attach-rebuild-replica status-replica status-rebuild-replica progress-replica progress-rebuild-replica stop-replica stop-rebuild-replica logs-replica logs-rebuild-replica "

if [[ -z "${cmd}" ]]; then
  usage
  exit 2
fi

if [[ "${no_database_commands}" != *" ${cmd} "* && -z "${db}" ]]; then
  usage
  exit 2
fi

if [[ "${no_database_commands}" == *" ${cmd} "* ]]; then
  db="all"
fi

session="mig_${db}"
session_all="migall_${db}"
session_data="migdata_${db}"
session_dump_schema="pgdump_schema_${db}"
session_dump_full="pgdump_full_${db}"
session_restore="pgrestore_${db}"
session_import_fdw="importfdw_${db}"
session_repair_replica="mariadb_replica_repair"
session_rebuild_replica="mariadb_replica_rebuild"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
log_dir="logs"
backup_dir="backups"
log_file="${log_dir}/migrate-${db}-${timestamp}.log"
log_file_all="${log_dir}/migrate-all-${db}-${timestamp}.log"
log_file_data="${log_dir}/migrate-data-${db}-${timestamp}.log"
log_file_dump_schema="${log_dir}/pgdump-schema-${db}-${timestamp}.log"
log_file_dump_full="${log_dir}/pgdump-full-${db}-${timestamp}.log"
log_file_restore="${log_dir}/pgrestore-${db}-${timestamp}.log"
log_file_import_fdw="${log_dir}/import-fdw-${db}-${timestamp}.log"
log_file_repair_replica="${log_dir}/mariadb-replica-repair-all-tmux-${timestamp}.log"
log_file_rebuild_replica="${log_dir}/mariadb-replica-rebuild-all-tmux-${timestamp}.log"
success_log_file="${log_dir}/migrate-${db}-sucess-${timestamp}.log"
success_log_file_all="${log_dir}/migrate-all-${db}-sucess-${timestamp}.log"
success_log_file_data="${log_dir}/migrate-data-${db}-sucess-${timestamp}.log"
success_log_file_dump_schema="${log_dir}/pgdump-schema-${db}-sucess-${timestamp}.log"
success_log_file_dump_full="${log_dir}/pgdump-full-${db}-sucess-${timestamp}.log"
success_log_file_restore="${log_dir}/pgrestore-${db}-sucess-${timestamp}.log"
success_log_file_import_fdw="${log_dir}/import-fdw-${db}-sucess-${timestamp}.log"
success_log_file_repair_replica="${log_dir}/mariadb-replica-repair-all-sucess-${timestamp}.log"
success_log_file_rebuild_replica="${log_dir}/mariadb-replica-rebuild-all-sucess-${timestamp}.log"
error_log_file="${log_dir}/migrate-${db}-error-${timestamp}.log"
error_log_file_all="${log_dir}/migrate-all-${db}-error-${timestamp}.log"
error_log_file_data="${log_dir}/migrate-data-${db}-error-${timestamp}.log"
error_log_file_dump_schema="${log_dir}/pgdump-schema-${db}-error-${timestamp}.log"
error_log_file_dump_full="${log_dir}/pgdump-full-${db}-error-${timestamp}.log"
error_log_file_restore="${log_dir}/pgrestore-${db}-error-${timestamp}.log"
error_log_file_import_fdw="${log_dir}/import-fdw-${db}-error-${timestamp}.log"
error_log_file_repair_replica="${log_dir}/mariadb-replica-repair-all-error-${timestamp}.log"
error_log_file_rebuild_replica="${log_dir}/mariadb-replica-rebuild-all-error-${timestamp}.log"
dump_schema_file="${backup_dir}/postgres-${db}-schema-${timestamp}.sql"
dump_full_file="${backup_dir}/postgres-${db}-full-${timestamp}.sql"

mkdir -p "${log_dir}" "${backup_dir}"

if [[ "${no_database_commands}" == *" ${cmd} "* ]]; then
  shift 1
else
  shift 2
fi

extra_args=()
if [[ "${1:-}" == "--" ]]; then
  shift
  extra_args=("$@")
fi

default_args=(--copy --no-count-total-rows --batch-size 10000)
default_args_all=(--copy --no-count-total-rows --batch-size 10000 --foreign-keys)
default_args_data=(--data-only --copy --no-count-total-rows --batch-size 10000)

shell_join() {
  local quoted=()
  local arg

  for arg in "$@"; do
    quoted+=("$(printf '%q' "${arg}")")
  done

  printf '%s' "${quoted[*]}"
}

latest_log_file() {
  ls -1t logs/migrate-"${db}"-*.log 2>/dev/null | grep -v -- "-error-" | grep -v -- "-sucess-" | head -n 1 || true
}

latest_log_file_all() {
  ls -1t logs/migrate-all-"${db}"-*.log 2>/dev/null | grep -v -- "-error-" | grep -v -- "-sucess-" | head -n 1 || true
}

latest_log_file_data() {
  ls -1t logs/migrate-data-"${db}"-*.log 2>/dev/null | grep -v -- "-error-" | grep -v -- "-sucess-" | head -n 1 || true
}

latest_log_file_repair_replica() {
  ls -1t logs/mariadb-replica-repair-all-tmux-*.log 2>/dev/null | grep -v -- "-error-" | grep -v -- "-sucess-" | head -n 1 || true
}

latest_log_file_rebuild_replica() {
  ls -1t logs/mariadb-replica-rebuild-all-tmux-*.log 2>/dev/null | grep -v -- "-error-" | grep -v -- "-sucess-" | head -n 1 || true
}

show_progress_hint() {
  local latest
  latest="$(latest_log_file)"
  if [[ -z "${latest}" ]]; then
    echo "No log file found yet under logs/migrate-${db}-*.log"
    return
  fi

  echo "Latest log: ${latest}"
  echo "Last 20 log lines:"
  tail -n 20 "${latest}" || true
}

show_progress_hint_all() {
  local latest
  latest="$(latest_log_file_all)"
  if [[ -z "${latest}" ]]; then
    echo "No log file found yet under logs/migrate-all-${db}-*.log"
    return
  fi

  echo "Latest log: ${latest}"
  echo "Last 20 log lines:"
  tail -n 20 "${latest}" || true
}

show_progress_hint_data() {
  local latest
  latest="$(latest_log_file_data)"
  if [[ -z "${latest}" ]]; then
    echo "No log file found yet under logs/migrate-data-${db}-*.log"
    return
  fi

  echo "Latest log: ${latest}"
  echo "Last 20 log lines:"
  tail -n 20 "${latest}" || true
}

show_progress_hint_repair_replica() {
  local latest
  latest="$(latest_log_file_repair_replica)"
  if [[ -z "${latest}" ]]; then
    echo "No log file found yet under logs/mariadb-replica-repair-all-tmux-*.log"
    return
  fi

  echo "Latest log: ${latest}"
  echo "Last 20 log lines:"
  tail -n 20 "${latest}" || true
}

show_progress_hint_rebuild_replica() {
  local latest
  latest="$(latest_log_file_rebuild_replica)"
  if [[ -z "${latest}" ]]; then
    echo "No log file found yet under logs/mariadb-replica-rebuild-all-tmux-*.log"
    return
  fi

  echo "Latest log: ${latest}"
  echo "Last 20 log lines:"
  tail -n 20 "${latest}" || true
}

postgres_env_cmd() {
  local database="$1"

  shell_join bash -lc "set -euo pipefail; if [[ -f .env ]]; then set -a; source .env; set +a; fi; : \"\${POSTGRES_HOST:?}\"; : \"\${POSTGRES_PORT:?}\"; : \"\${POSTGRES_USER:?}\"; : \"\${POSTGRES_PASSWORD:?}\"; export PGHOST=\"\${POSTGRES_HOST}\" PGPORT=\"\${POSTGRES_PORT}\" PGUSER=\"\${POSTGRES_USER}\" PGPASSWORD=\"\${POSTGRES_PASSWORD}\" PGDATABASE=\"${database}\"; exec \"\$@\"" --
}

start_tmux_logged_job() {
  local session_name="$1"
  local log_path="$2"
  local success_log_path="$3"
  local error_log_path="$4"
  local job_label="$5"
  local job_cmd="$6"

  if tmux has-session -t "${session_name}" 2>/dev/null; then
    echo "tmux session already exists: ${session_name}" >&2
    echo "Use: tmux attach -t ${session_name}" >&2
    exit 1
  fi

  tmux new-session -d -s "${session_name}" -c "$(pwd)" \
    "set -o pipefail; echo \"[start] $(date -Is) ${job_label}\" | tee -a \"${log_path}\"; if ${job_cmd} 2>&1 | tee -a \"${log_path}\"; then echo \"[done]  \$(date -Is)\" | tee -a \"${log_path}\"; cp \"${log_path}\" \"${success_log_path}\"; echo \"[success-log] ${success_log_path}\" | tee -a \"${log_path}\" \"${success_log_path}\"; exit 0; else status=\$?; cp \"${log_path}\" \"${error_log_path}\"; echo \"[error] \$(date -Is) exit=\${status}\" | tee -a \"${log_path}\" \"${error_log_path}\"; echo \"[error-log] ${error_log_path}\" | tee -a \"${log_path}\"; exec bash; fi"

  echo "Started: tmux attach -t ${session_name}"
  echo "Log: ${log_path}"
  echo "Success log on completion: ${success_log_path}"
  echo "Error log on failure: ${error_log_path}"
}

case "${cmd}" in
  start)
    if tmux has-session -t "${session}" 2>/dev/null; then
      echo "tmux session already exists: ${session}" >&2
      echo "Use: bash scripts/mig.sh attach ${db}" >&2
      exit 1
    fi

    # Keep tmux open only on failure so the session is inspectable.
    migrate_cmd="$(shell_join node src/index.js migrate "${db}" "${default_args[@]}" "${extra_args[@]}")"
    tmux new-session -d -s "${session}" -c "$(pwd)" \
      "set -o pipefail; echo \"[start] $(date -Is) db=${db}\" | tee -a \"${log_file}\"; if ${migrate_cmd} 2>&1 | tee -a \"${log_file}\"; then echo \"[done]  \$(date -Is)\" | tee -a \"${log_file}\"; if node scripts/mig-summary.js \"${db}\" tables 2>&1 | tee -a \"${log_file}\"; then cp \"${log_file}\" \"${success_log_file}\"; echo \"[success-log] ${success_log_file}\" | tee -a \"${log_file}\" \"${success_log_file}\"; exit 0; else status=\$?; cp \"${log_file}\" \"${error_log_file}\"; echo \"[error] \$(date -Is) summary-exit=\${status}\" | tee -a \"${log_file}\" \"${error_log_file}\"; echo \"[error-log] ${error_log_file}\" | tee -a \"${log_file}\"; exec bash; fi; else status=\$?; cp \"${log_file}\" \"${error_log_file}\"; echo \"[error] \$(date -Is) exit=\${status}\" | tee -a \"${log_file}\" \"${error_log_file}\"; echo \"[error-log] ${error_log_file}\" | tee -a \"${log_file}\"; exec bash; fi"

    echo "Started: tmux attach -t ${session}"
    echo "Log: ${log_file}"
    echo "Success log on completion: ${success_log_file}"
    echo "Error log on failure: ${error_log_file}"
    ;;

  start-all)
    if tmux has-session -t "${session_all}" 2>/dev/null; then
      echo "tmux session already exists: ${session_all}" >&2
      echo "Use: bash scripts/mig.sh attach-all ${db}" >&2
      exit 1
    fi

    migrate_all_cmd="$(shell_join node src/index.js migrate-all "${db}" "${default_args_all[@]}" "${extra_args[@]}")"
    tmux new-session -d -s "${session_all}" -c "$(pwd)" \
      "set -o pipefail; echo \"[start] $(date -Is) db=${db}\" | tee -a \"${log_file_all}\"; if ${migrate_all_cmd} 2>&1 | tee -a \"${log_file_all}\"; then echo \"[done]  \$(date -Is)\" | tee -a \"${log_file_all}\"; if node scripts/mig-summary.js \"${db}\" all 2>&1 | tee -a \"${log_file_all}\"; then cp \"${log_file_all}\" \"${success_log_file_all}\"; echo \"[success-log] ${success_log_file_all}\" | tee -a \"${log_file_all}\" \"${success_log_file_all}\"; exit 0; else status=\$?; cp \"${log_file_all}\" \"${error_log_file_all}\"; echo \"[error] \$(date -Is) summary-exit=\${status}\" | tee -a \"${log_file_all}\" \"${error_log_file_all}\"; echo \"[error-log] ${error_log_file_all}\" | tee -a \"${log_file_all}\"; exec bash; fi; else status=\$?; cp \"${log_file_all}\" \"${error_log_file_all}\"; echo \"[error] \$(date -Is) exit=\${status}\" | tee -a \"${log_file_all}\" \"${error_log_file_all}\"; echo \"[error-log] ${error_log_file_all}\" | tee -a \"${log_file_all}\"; exec bash; fi"

    echo "Started: tmux attach -t ${session_all}"
    echo "Log: ${log_file_all}"
    echo "Success log on completion: ${success_log_file_all}"
    echo "Error log on failure: ${error_log_file_all}"
    ;;

  start-data)
    if tmux has-session -t "${session_data}" 2>/dev/null; then
      echo "tmux session already exists: ${session_data}" >&2
      echo "Use: bash scripts/mig.sh attach-data ${db}" >&2
      exit 1
    fi

    migrate_data_cmd="$(shell_join node src/index.js migrate "${db}" "${default_args_data[@]}" "${extra_args[@]}")"
    tmux new-session -d -s "${session_data}" -c "$(pwd)" \
      "set -o pipefail; echo \"[start] $(date -Is) db=${db} mode=data-only\" | tee -a \"${log_file_data}\"; if ${migrate_data_cmd} 2>&1 | tee -a \"${log_file_data}\"; then echo \"[done]  \$(date -Is)\" | tee -a \"${log_file_data}\"; if node scripts/mig-summary.js \"${db}\" tables 2>&1 | tee -a \"${log_file_data}\"; then cp \"${log_file_data}\" \"${success_log_file_data}\"; echo \"[success-log] ${success_log_file_data}\" | tee -a \"${log_file_data}\" \"${success_log_file_data}\"; exit 0; else status=\$?; cp \"${log_file_data}\" \"${error_log_file_data}\"; echo \"[error] \$(date -Is) summary-exit=\${status}\" | tee -a \"${log_file_data}\" \"${error_log_file_data}\"; echo \"[error-log] ${error_log_file_data}\" | tee -a \"${log_file_data}\"; exec bash; fi; else status=\$?; cp \"${log_file_data}\" \"${error_log_file_data}\"; echo \"[error] \$(date -Is) exit=\${status}\" | tee -a \"${log_file_data}\" \"${error_log_file_data}\"; echo \"[error-log] ${error_log_file_data}\" | tee -a \"${log_file_data}\"; exec bash; fi"

    echo "Started: tmux attach -t ${session_data}"
    echo "Log: ${log_file_data}"
    echo "Success log on completion: ${success_log_file_data}"
    echo "Error log on failure: ${error_log_file_data}"
    ;;

  attach)
    tmux attach -t "${session}"
    ;;

  attach-all)
    tmux attach -t "${session_all}"
    ;;

  attach-data)
    tmux attach -t "${session_data}"
    ;;

  attach-replica)
    tmux attach -t "${session_repair_replica}"
    ;;

  attach-rebuild-replica)
    tmux attach -t "${session_rebuild_replica}"
    ;;

  status)
    if tmux has-session -t "${session}" 2>/dev/null; then
      echo "running: ${session}"
      echo
      echo "(Note) status 只代表 tmux 還在，不代表已 commit 到資料庫。"
      echo "      要看實際進度請看 logs 或 attach tmux。"
      echo
      show_progress_hint
    else
      echo "not running: ${session}"
      exit 1
    fi
    ;;

  status-all)
    if tmux has-session -t "${session_all}" 2>/dev/null; then
      echo "running: ${session_all}"
      echo
      echo "(Note) status 只代表 tmux 還在，不代表已 commit 到資料庫。"
      echo "      要看實際進度請看 logs 或 attach tmux。"
      echo
      show_progress_hint_all
    else
      echo "not running: ${session_all}"
      exit 1
    fi
    ;;

  status-data)
    if tmux has-session -t "${session_data}" 2>/dev/null; then
      echo "running: ${session_data}"
      echo
      echo "(Note) status 只代表 tmux 還在，不代表已 commit 到資料庫。"
      echo "      要看實際進度請看 logs 或 attach tmux。"
      echo
      show_progress_hint_data
    else
      echo "not running: ${session_data}"
      exit 1
    fi
    ;;

  status-replica)
    if tmux has-session -t "${session_repair_replica}" 2>/dev/null; then
      echo "running: ${session_repair_replica}"
      echo
      echo "(Note) status 只代表 tmux 還在，不代表 MariaDB replica 已追平。"
      echo "      要看實際進度請看 logs 或 attach tmux。"
      echo
      show_progress_hint_repair_replica
    else
      echo "not running: ${session_repair_replica}"
      exit 1
    fi
    ;;

  status-rebuild-replica)
    if tmux has-session -t "${session_rebuild_replica}" 2>/dev/null; then
      echo "running: ${session_rebuild_replica}"
      echo
      echo "(Note) status 只代表 tmux 還在，不代表 MariaDB replica 已重建完成。"
      echo "      要看實際進度請看 logs 或 attach tmux。"
      echo
      show_progress_hint_rebuild_replica
    else
      echo "not running: ${session_rebuild_replica}"
      exit 1
    fi
    ;;

  progress)
    if tmux has-session -t "${session}" 2>/dev/null; then
      show_progress_hint
    else
      echo "not running: ${session}"
      exit 1
    fi
    ;;

  progress-all)
    if tmux has-session -t "${session_all}" 2>/dev/null; then
      show_progress_hint_all
    else
      echo "not running: ${session_all}"
      exit 1
    fi
    ;;

  progress-data)
    if tmux has-session -t "${session_data}" 2>/dev/null; then
      show_progress_hint_data
    else
      echo "not running: ${session_data}"
      exit 1
    fi
    ;;

  progress-replica)
    if tmux has-session -t "${session_repair_replica}" 2>/dev/null; then
      show_progress_hint_repair_replica
    else
      echo "not running: ${session_repair_replica}"
      exit 1
    fi
    ;;

  progress-rebuild-replica)
    if tmux has-session -t "${session_rebuild_replica}" 2>/dev/null; then
      show_progress_hint_rebuild_replica
    else
      echo "not running: ${session_rebuild_replica}"
      exit 1
    fi
    ;;

  stop)
    # Graceful stop: send Ctrl-C to the session's active pane.
    tmux send-keys -t "${session}" C-c
    echo "Sent Ctrl-C to ${session}"
    ;;

  stop-all)
    tmux send-keys -t "${session_all}" C-c
    echo "Sent Ctrl-C to ${session_all}"
    ;;

  stop-data)
    tmux send-keys -t "${session_data}" C-c
    echo "Sent Ctrl-C to ${session_data}"
    ;;

  stop-replica)
    tmux send-keys -t "${session_repair_replica}" C-c
    echo "Sent Ctrl-C to ${session_repair_replica}"
    ;;

  stop-rebuild-replica)
    tmux send-keys -t "${session_rebuild_replica}" C-c
    echo "Sent Ctrl-C to ${session_rebuild_replica}"
    ;;

  kill)
    tmux kill-session -t "${session}"
    echo "Killed ${session}"
    ;;

  kill-all)
    tmux kill-session -t "${session_all}"
    echo "Killed ${session_all}"
    ;;

  kill-data)
    tmux kill-session -t "${session_data}"
    echo "Killed ${session_data}"
    ;;

  logs)
    ls -1t logs/migrate-"${db}"-*.log 2>/dev/null | head -n 10 || true
    ;;

  logs-all)
    ls -1t logs/migrate-all-"${db}"-*.log 2>/dev/null | head -n 10 || true
    ;;

  logs-data)
    ls -1t logs/migrate-data-"${db}"-*.log 2>/dev/null | head -n 10 || true
    ;;

  logs-replica)
    ls -1t logs/mariadb-replica-repair-all-*.log 2>/dev/null | head -n 10 || true
    ;;

  logs-rebuild-replica)
    ls -1t logs/mariadb-replica-rebuild-all-*.log logs/rebuild-mariadb-replica-*.log 2>/dev/null | head -n 10 || true
    ;;

  dump-schema)
    require_cmd pg_dump
    dump_cmd="$(postgres_env_cmd "${db}") $(shell_join pg_dump --format=plain --verbose --schema-only --create --clean --if-exists --file "${dump_schema_file}" "${db}")"
    start_tmux_logged_job "${session_dump_schema}" "${log_file_dump_schema}" "${success_log_file_dump_schema}" "${error_log_file_dump_schema}" "db=${db} mode=dump-schema file=${dump_schema_file}" "${dump_cmd}"
    echo "Dump file: ${dump_schema_file}"
    ;;

  dump-full)
    require_cmd pg_dump
    dump_cmd="$(postgres_env_cmd "${db}") $(shell_join pg_dump --format=plain --verbose --create --clean --if-exists --file "${dump_full_file}" "${db}")"
    start_tmux_logged_job "${session_dump_full}" "${log_file_dump_full}" "${success_log_file_dump_full}" "${error_log_file_dump_full}" "db=${db} mode=dump-full file=${dump_full_file}" "${dump_cmd}"
    echo "Dump file: ${dump_full_file}"
    ;;

  restore)
    require_cmd psql
    dump_file="${1:-}"

    if [[ -z "${dump_file}" ]]; then
      echo "Missing dump.sql path." >&2
      usage
      exit 2
    fi

    if [[ ! -f "${dump_file}" ]]; then
      echo "Dump file not found: ${dump_file}" >&2
      exit 1
    fi

    restore_cmd="$(postgres_env_cmd "\${POSTGRES_MAINTENANCE_DATABASE:-postgres}") $(shell_join psql --set ON_ERROR_STOP=on --file "${dump_file}")"
    start_tmux_logged_job "${session_restore}" "${log_file_restore}" "${success_log_file_restore}" "${error_log_file_restore}" "db=${db} mode=restore file=${dump_file}" "${restore_cmd}"
    ;;

  import-fdw)
    import_fdw_cmd="$(shell_join node scripts/import-mysql-fdw.js "${db}" "${db}")"
    start_tmux_logged_job "${session_import_fdw}" "${log_file_import_fdw}" "${success_log_file_import_fdw}" "${error_log_file_import_fdw}" "db=${db} mode=import-fdw schema=mariadb view_schema=mariadb_views" "${import_fdw_cmd}"
    ;;

  repair-replica)
    repair_replica_cmd="$(shell_join node scripts/repair-mariadb-replica.js --all --repair --allow-skip-event --until-caught-up --max-rounds 2000 --wait-ms 5000 "${extra_args[@]}")"
    start_tmux_logged_job "${session_repair_replica}" "${log_file_repair_replica}" "${success_log_file_repair_replica}" "${error_log_file_repair_replica}" "mode=mariadb-replica-repair scope=all until-caught-up" "${repair_replica_cmd}"
    ;;

  rebuild-replica)
    rebuild_replica_cmd="$(shell_join bash scripts/rebuild-mariadb-replica.sh "${extra_args[@]}")"
    start_tmux_logged_job "${session_rebuild_replica}" "${log_file_rebuild_replica}" "${success_log_file_rebuild_replica}" "${error_log_file_rebuild_replica}" "mode=mariadb-replica-rebuild scope=all destructive=yes" "${rebuild_replica_cmd}"
    ;;

  estimate-rebuild-replica)
    bash scripts/rebuild-mariadb-replica.sh --estimate "${extra_args[@]}"
    ;;

  *)
    usage
    exit 2
    ;;
esac
