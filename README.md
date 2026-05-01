# MariaDB to PostgreSQL Migration

Node.js ESM project skeleton for migrating data from MariaDB to PostgreSQL.

## TL;DR（推薦、平常只用這個）

標準操作只跑全量 migration（tables + views + routines + triggers + foreign keys）：

```bash
bash scripts/mig.sh start-all <database>
```

如果結構已經確認好，只要清空目標資料後重搬純資料：

```bash
bash scripts/mig.sh start-data <database>
```

看進度 / 接回 tmux：

```bash
bash scripts/mig.sh status-all <database>
bash scripts/mig.sh attach-all <database>
```

停止作業：

```bash
bash scripts/mig.sh stop-all <database>
```

備註：`mig.sh` 的 `start-all` 會預設帶 `--copy --no-count-total-rows --batch-size 10000 --foreign-keys`。要傳額外參數給 `node src/index.js migrate-all` 用 `--` 接在後面即可。
`start-data` 會預設帶 `--data-only --copy --no-count-total-rows --batch-size 10000`，會先一次清空選定目標表資料，再逐表載入並核對 MariaDB / PostgreSQL 筆數；過程不會重建 table、index、view、routine、trigger 或 comment。

## Requirements

- Node.js 20+
- Access to the source MariaDB database
- Access to the target PostgreSQL database

## Install

Run these commands:

```bash
npm install
cp .env.example .env
```

Then edit `.env` with the real connection settings.

## Commands

```bash
npm run check
npm run migrate:all
npm run grant
npm run lint
```

`npm run check` verifies both database connections.

`npm run migrate:all` runs the full migration.

Recommended direct CLI examples:

```bash
node src/index.js migrate-all acc
node src/index.js migrate-all acc --start-at d132
node src/index.js migrate-all acc --start-after d132
node src/index.js migrate-all acc --schema legacy
node src/index.js migrate-all acc --batch-size 500
node src/index.js migrate-all acc --copy --no-count-total-rows --batch-delay-ms 25
node src/index.js grant new
node src/index.js grant new --schema legacy
```

如果希望 SSH 斷線後 migration 繼續跑，使用 tmux helper：

```bash
bash scripts/mig.sh start-all acc
bash scripts/mig.sh start-data acc
bash scripts/mig.sh attach-all acc
bash scripts/mig.sh stop-all acc
```

其他常用 tmux helper：

```bash
bash scripts/mig.sh status-all acc
bash scripts/mig.sh logs-all acc
```

Pass extra args to `node src/index.js migrate-all` by adding `--`:

```bash
bash scripts/mig.sh start-all acc -- --schema public --batch-delay-ms 25
```

The helper defaults to `--copy --no-count-total-rows --batch-size 10000 --foreign-keys` and writes logs to `logs/migrate-all-<db>-<timestamp>.log`.

`node src/index.js migrate-all` uses `MARIADB_DATABASE` and `POSTGRES_DATABASE` from `.env`.

`node src/index.js migrate-all acc` runs table/data migration first, then routine stubs, views, full routines, a second view pass, triggers, and foreign key recreation for MariaDB database `acc` into PostgreSQL database `acc`. This order leaves function/procedure placeholders before views are created and retries views after full routine definitions are available.

If existing rows fail foreign key validation, the migrator falls back to `NOT VALID` foreign keys so the constraint definition still exists and can be validated later after data cleanup.

`node src/index.js grant new` applies `POSTGRES_GRANT_USERS` permissions on the PostgreSQL database/schema without running any migration steps.

Low-level commands such as `migrate`, `migrate-views`, `migrate-routines`, and `migrate-triggers` still exist in the CLI for development/debugging, but they are not the recommended operational path.

## Migration Behavior

The migrator currently:

- Reads MariaDB base tables from `INFORMATION_SCHEMA`.
- Creates the target PostgreSQL database when it does not already exist.
- Creates the target PostgreSQL schema if needed.
- Drops and recreates each target table by default.
- Converts common MariaDB column types to PostgreSQL types.
- Preserves primary keys.
- Copies data in batches.
- Recreates normal and unique indexes after data load.
- Recreates foreign key constraints after all table data is loaded, falling back to `NOT VALID` constraints when existing data fails validation.
- Migrates functions and procedures with same-signature stubs for failures and writes failed definitions to a JSONL log.
- Migrates triggers with pass-through stubs for failures and writes failed definitions to a JSONL log.
- Migrates views with empty same-column stubs for failures and writes failed definitions to a JSONL log.
- Converts MariaDB `auto_increment` columns to PostgreSQL identity columns.
- Resets identity sequences after copying explicit IDs.
- Converts unsupported zero dates such as `0000-00-00` to `NULL`.

Each foreign key is attempted independently; failures are logged and skipped so the migration can continue.

## Environment Options

```text
POSTGRES_SCHEMA=public
POSTGRES_MAINTENANCE_DATABASE=postgres
POSTGRES_GRANT_USERS=marco
POSTGRES_OWNER_ROLE=marco
POSTGRES_USE_COPY=false
COUNT_TOTAL_ROWS=true
BATCH_DELAY_MS=
MIGRATION_TABLES=users,orders
MIGRATION_START_AT_TABLE=
MIGRATION_START_AFTER_TABLE=
CREATE_SCHEMA=true
TRUNCATE_BEFORE_LOAD=false
CREATE_FOREIGN_KEYS=false
DRY_RUN=false
BATCH_SIZE=1000
```

`MIGRATION_TABLES` is optional. Leave it empty to migrate all MariaDB base tables.

`MIGRATION_START_AT_TABLE` / `--start-at` starts table migration at that table in the normal sorted table order. This is useful after stopping a long run where previous tables already committed. `MIGRATION_START_AFTER_TABLE` / `--start-after` starts with the next table after the named one.

`CREATE_FOREIGN_KEYS` is still available as a low-level config switch, but the standard `start-all` helper already enables `--foreign-keys` by default.

`POSTGRES_MAINTENANCE_DATABASE` is used only when the target PostgreSQL database needs to be created.

`TRUNCATE_BEFORE_LOAD=true` assumes the PostgreSQL table already exists. The default mode is safer for a fresh target because it drops and recreates target tables.

`POSTGRES_GRANT_USERS` is optional. When set, the migrator will grant:

- `CONNECT` on the target database
- `USAGE` on the target schema
- `SELECT` on all tables/views in the target schema
- `USAGE, SELECT` on all sequences in the target schema
- `EXECUTE` on all functions/procedures in the target schema

It also applies matching default privileges so objects created by the migration user remain accessible.

`POSTGRES_OWNER_ROLE` is optional. When set, the migrator will attempt to transfer ownership of the target database, schema, tables, views, sequences, functions, and procedures to this role. This is required if the role needs to be able to `DROP`/`ALTER` objects, since `GRANT ALL` alone does not provide ownership.

`POSTGRES_USE_COPY=true` switches table loads to PostgreSQL `COPY FROM STDIN (FORMAT csv)` which is usually much faster than batched inserts for multi-million row tables.

`COUNT_TOTAL_ROWS=false` skips `SELECT COUNT(*)` on MariaDB for each table. This reduces load on the source database, but progress logs will not have a total row count.

`BATCH_DELAY_MS` adds a sleep between batches to reduce load on MariaDB. Start with `25`-`100` ms when migrating against a live production server.

## Project Layout

```text
src/
  config.js              Environment loading and validation
  db/
    mariadb.js           MariaDB connection pool
    postgres.js          PostgreSQL connection pool
  schema/
    mariadb.js           MariaDB schema introspection
    postgres.js          PostgreSQL DDL helpers
    type-mapping.js      MariaDB to PostgreSQL type mapping
  migrations/
    index.js             Migration orchestration
    routine.js           Function/procedure migration workflow
    row-transform.js     Row value normalization
    table.js             Per-table migration workflow
    trigger.js           Trigger migration workflow
  utils/
    sql.js               SQL quoting and placeholder helpers
  index.js               CLI entrypoint
```
