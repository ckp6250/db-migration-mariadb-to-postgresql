#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

mig_script="scripts/mig.sh"
state_dir=".tmp"
last_database_file="${state_dir}/mig-menu-last-database"

if [[ ! -f "${mig_script}" ]]; then
  echo "找不到 ${mig_script}" >&2
  exit 1
fi

pause() {
  echo
  read -r -p "按 Enter 回到選單..."
}

read_database() {
  local last_database=""
  if [[ -f "${last_database_file}" ]]; then
    last_database="$(<"${last_database_file}")"
  fi

  database=""
  while [[ -z "${database}" ]]; do
    if [[ -n "${last_database}" ]]; then
      read -r -p "請輸入資料庫名稱 [${last_database}]：" database
      database="${database:-${last_database}}"
    else
      read -r -p "請輸入資料庫名稱：" database
    fi

    if [[ -z "${database}" ]]; then
      echo "資料庫名稱不可空白。"
    fi
  done

  mkdir -p "${state_dir}"
  printf '%s\n' "${database}" > "${last_database_file}"
}

read_extra_args() {
  extra_args=""
  read -r -p "請輸入額外參數（可直接 Enter 略過）：" extra_args
}

read_restore_file() {
  restore_file=""
  while [[ -z "${restore_file}" ]]; do
    read -r -p "請輸入要回存的 SQL 檔路徑：" restore_file

    if [[ -z "${restore_file}" ]]; then
      echo "SQL 檔路徑不可空白。"
    fi
  done
}

read_source_dump_file() {
  source_dump_file=""
  while [[ -z "${source_dump_file}" ]]; do
    read -r -p "請輸入已傳回本機的 primary dump 檔路徑（.zip/.sql/.sql.gz）：" source_dump_file

    if [[ -z "${source_dump_file}" ]]; then
      echo "dump 檔路徑不可空白。"
    elif [[ ! -f "${source_dump_file}" ]]; then
      echo "找不到 dump 檔：${source_dump_file}"
      source_dump_file=""
    fi
  done
}

run_all() {
  local action="$1"
  local needs_extra_args="${2:-false}"

  read_database

  if [[ "${needs_extra_args}" == "true" ]]; then
    read_extra_args
    if [[ -n "${extra_args}" ]]; then
      read -r -a parsed_extra_args <<< "${extra_args}"
      bash "${mig_script}" "${action}" "${database}" -- "${parsed_extra_args[@]}"
      return
    fi
  fi

  bash "${mig_script}" "${action}" "${database}"
}

latest_log_file() {
  ls -1t logs/migrate-all-"${database}"-*.log 2>/dev/null | grep -v -- "-error-" | grep -v -- "-sucess-" | head -n 1 || true
}

resolve_resume_args() {
  local log_file="$1"
  local latest_started=""
  local latest_completed=""
  local latest_started_completed="false"
  local line=""

  resume_args=()

  while IFS= read -r line; do
    if [[ "${line}" == *'"msg":"Preparing table migration"'* && "${line}" =~ \"tableName\":\"([^\"]+)\" ]]; then
      latest_started="${BASH_REMATCH[1]}"
      latest_started_completed="false"
    fi

    if [[ "${line}" == *'"msg":"Table migration completed"'* && "${line}" =~ \"tableName\":\"([^\"]+)\" ]]; then
      latest_completed="${BASH_REMATCH[1]}"
      if [[ "${latest_completed}" == "${latest_started}" ]]; then
        latest_started_completed="true"
      fi
    fi
  done < "${log_file}"

  if [[ -z "${latest_started}" ]]; then
    echo "最新 log 找不到 table migration 記錄：${log_file}" >&2
    return 1
  fi

  if [[ "${latest_started_completed}" == "true" ]]; then
    resume_args=(--start-after "${latest_completed}")
  else
    resume_args=(--start-at "${latest_started}")
  fi
}

run_resume_all() {
  local latest_log=""

  read_database

  latest_log="$(latest_log_file)"
  if [[ -z "${latest_log}" ]]; then
    echo "找不到可接續的 log。"
    return 0
  fi

  if ! resolve_resume_args "${latest_log}"; then
    return 0
  fi

  echo "接續來源 log：${latest_log}"
  echo "自動接續參數：${resume_args[*]}"

  read_extra_args
  if [[ -n "${extra_args}" ]]; then
    read -r -a parsed_extra_args <<< "${extra_args}"
    bash "${mig_script}" start-all "${database}" -- "${resume_args[@]}" "${parsed_extra_args[@]}"
    return
  fi

  bash "${mig_script}" start-all "${database}" -- "${resume_args[@]}"
}

stop_all_session() {
  read_database

  if bash "${mig_script}" stop-all "${database}"; then
    sleep 2
  fi

  if bash "${mig_script}" status-all "${database}" >/dev/null 2>&1; then
    echo "tmux session 仍存在，改為強制關閉。"
    bash "${mig_script}" kill-all "${database}"
  else
    echo "migrate-all 已停止。"
  fi
}

stop_data_session() {
  read_database

  if bash "${mig_script}" stop-data "${database}"; then
    sleep 2
  fi

  if bash "${mig_script}" status-data "${database}" >/dev/null 2>&1; then
    echo "tmux session 仍存在，改為強制關閉。"
    bash "${mig_script}" kill-data "${database}"
  else
    echo "migrate-data 已停止。"
  fi
}

stop_replica_session() {
  if bash "${mig_script}" stop-replica; then
    sleep 2
  fi

  if bash "${mig_script}" status-replica >/dev/null 2>&1; then
    echo "MariaDB replica repair tmux session 仍存在，請用 tmux kill-session -t mariadb_replica_repair 強制關閉。"
  else
    echo "MariaDB replica repair 已停止。"
  fi
}

stop_rebuild_replica_session() {
  if bash "${mig_script}" stop-rebuild-replica; then
    sleep 2
  fi

  if bash "${mig_script}" status-rebuild-replica >/dev/null 2>&1; then
    echo "MariaDB replica rebuild tmux session 仍存在，請用 tmux kill-session -t mariadb_replica_rebuild 強制關閉。"
  else
    echo "MariaDB replica rebuild 已停止。"
  fi
}

run_rebuild_replica() {
  echo "第20項只接受已經從資料庫主機傳回本機的 dump 檔，不會連 primary dump，也不會鎖 primary。"
  read_source_dump_file
  echo
  echo "警告：這會清空本機 replica 的非系統資料庫，並從本機 dump 檔匯入。"
  echo "dump 檔必須是在資料庫主機上用 --master-data=2 產生，才能接續 replication 座標。"
  read -r -p "確定要啟動 rebuild-replica 嗎？請輸入 YES：" answer

  if [[ "${answer}" != "YES" ]]; then
    echo "已取消。"
    return
  fi

  read_extra_args
  if [[ -n "${extra_args}" ]]; then
    read -r -a parsed_extra_args <<< "${extra_args}"
    bash "${mig_script}" rebuild-replica -- --yes --source-dump "${source_dump_file}" "${parsed_extra_args[@]}"
    echo
    echo "rebuild-replica 已送進 tmux："
    echo "  26 attach-rebuild-replica"
    echo "  27 status-rebuild-replica"
    echo "  28 progress-rebuild-replica"
    echo "  29 logs-rebuild-replica"
    echo "  30 stop-rebuild-replica"
    return
  fi

  bash "${mig_script}" rebuild-replica -- --yes --source-dump "${source_dump_file}"
  echo
  echo "rebuild-replica 已送進 tmux："
  echo "  26 attach-rebuild-replica"
  echo "  27 status-rebuild-replica"
  echo "  28 progress-rebuild-replica"
  echo "  29 logs-rebuild-replica"
  echo "  30 stop-rebuild-replica"
}

run_restore() {
  read_database
  read_restore_file
  bash "${mig_script}" restore "${database}" "${restore_file}"
}

show_menu() {
  clear
  cat <<'EOF'
資料庫移轉工具選單
----------------
 1. start-all   - 開始 migrate-all（tables + views + routines + triggers + foreign keys）
 2. resume-all  - 自動接續 migrate-all（從最新 log 推算 table）
 3. attach-all  - 連進 migrate-all tmux
 4. status-all  - 查看 migrate-all 狀態
 5. progress-all- 查看 migrate-all 最新 log
 6. stop-all    - 停止 migrate-all（先 Ctrl-C，仍存在則強制關閉）
 7. logs-all    - 列出 migrate-all logs
 8. tmux ls     - 列出所有 tmux session
 9. start-data  - 只搬移純資料（先清空目標資料，不改結構，逐表核對筆數）
10. attach-data - 連進 migrate-data tmux
11. status-data - 查看 migrate-data 狀態
12. progress-data - 查看 migrate-data 最新 log
13. stop-data   - 停止 migrate-data（先 Ctrl-C，仍存在則強制關閉）
14. logs-data   - 列出 migrate-data logs
15. dump-schema - 備份 PostgreSQL 完整結構定義（不含資料，pg_dump schema-only）
16. dump-full   - 備份 PostgreSQL 完整結構定義 + 資料（pg_dump full）
17. restore     - 回存 PostgreSQL SQL dump（psql，走 tmux）
18. import-fdw  - 匯入 MariaDB 外部表（表到 mariadb，view 到 mariadb_views，走 tmux）
19. repair-replica - 修復 MariaDB 主從同步並反覆測試直到追平（走 tmux）
	20. rebuild-replica - 用已傳回本機的 dump/zip 重建本機 MariaDB replica（會清空 replica，走 tmux）
21. attach-replica - 連進 MariaDB replica repair tmux（第19項）
22. status-replica - 查看 MariaDB replica repair 狀態（第19項）
23. progress-replica - 查看 MariaDB replica repair 最新 log（第19項）
24. logs-replica - 列出 MariaDB replica repair logs（第19項）
25. stop-replica - 停止 MariaDB replica repair（第19項）
26. attach-rebuild-replica - 連進 MariaDB replica rebuild tmux（第20項）
27. status-rebuild-replica - 查看 MariaDB replica rebuild 狀態（第20項）
28. progress-rebuild-replica - 查看 MariaDB replica rebuild 最新 log（第20項）
29. logs-rebuild-replica - 列出 MariaDB replica rebuild logs（第20項）
30. stop-rebuild-replica - 停止 MariaDB replica rebuild（第20項）
31. dump-host-command - 顯示資料庫主機上 dump + zip 的指令範本

 0. 結束
----------------
EOF
}

while true; do
  show_menu
  read -r -p "執行項目：" menu_item
  echo

  case "${menu_item}" in
    1)
      run_all start-all true
      pause
      ;;
    2)
      run_resume_all
      pause
      ;;
    3)
      run_all attach-all
      ;;
    4)
      run_all status-all
      pause
      ;;
    5)
      run_all progress-all
      pause
      ;;
    6)
      stop_all_session
      pause
      ;;
    7)
      run_all logs-all
      pause
      ;;
    8)
      tmux ls || true
      pause
      ;;
    9)
      run_all start-data true
      pause
      ;;
    10)
      run_all attach-data
      ;;
    11)
      run_all status-data
      pause
      ;;
    12)
      run_all progress-data
      pause
      ;;
    13)
      stop_data_session
      pause
      ;;
    14)
      run_all logs-data
      pause
      ;;
    15)
      run_all dump-schema
      pause
      ;;
    16)
      run_all dump-full
      pause
      ;;
    17)
      run_restore
      pause
      ;;
    18)
      run_all import-fdw
      pause
      ;;
    19)
      bash "${mig_script}" repair-replica
      pause
      ;;
    20)
      run_rebuild_replica
      pause
      ;;
    21)
      bash "${mig_script}" attach-replica
      ;;
    22)
      bash "${mig_script}" status-replica
      pause
      ;;
    23)
      bash "${mig_script}" progress-replica
      pause
      ;;
    24)
      bash "${mig_script}" logs-replica
      pause
      ;;
    25)
      stop_replica_session
      pause
      ;;
    26)
      bash "${mig_script}" attach-rebuild-replica
      ;;
    27)
      bash "${mig_script}" status-rebuild-replica
      pause
      ;;
    28)
      bash "${mig_script}" progress-rebuild-replica
      pause
      ;;
    29)
      bash "${mig_script}" logs-rebuild-replica
      pause
      ;;
    30)
      stop_rebuild_replica_session
      pause
      ;;
    31)
      bash "${mig_script}" estimate-rebuild-replica
      pause
      ;;
    0)
      echo "結束。"
      exit 0
      ;;
    *)
      echo "無效的執行項目：${menu_item}"
      pause
      ;;
  esac
done
