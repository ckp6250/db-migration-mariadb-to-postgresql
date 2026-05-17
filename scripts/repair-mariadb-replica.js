import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { Command } from 'commander';
import * as mariadb from 'mariadb';
import { loadConfig } from '../src/config.js';
import { quoteMariaIdentifier } from '../src/utils/sql.js';

const program = new Command();

function timestamp() {
  return new Date().toISOString().replaceAll(/[-:]/g, '').replaceAll(/\..+/g, '').replace('T', '-');
}

function normalizeDatabaseName(value) {
  return String(value ?? '').trim();
}

function createPool(config) {
  const poolConfig = { ...config };
  delete poolConfig.database;
  return mariadb.createPool({
    connectTimeout: 5000,
    acquireTimeout: 6000,
    ...poolConfig
  });
}

function stringify(value) {
  return JSON.stringify(value, (_key, item) => (
    typeof item === 'bigint' ? item.toString() : item
  ), 2);
}

async function writeLog(logFile, entry) {
  await appendFile(logFile, `${stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

async function queryFirst(pool, sql, params = []) {
  const rows = await pool.query(sql, params);
  return rows[0] ?? null;
}

async function queryStatus(replicaPool) {
  try {
    const row = await queryFirst(replicaPool, 'SHOW REPLICA STATUS');
    if (row) {
      return { row, syntax: 'REPLICA' };
    }
  } catch (error) {
    if (!/syntax|right syntax|unknown/i.test(error.message)) {
      throw error;
    }
  }

  const row = await queryFirst(replicaPool, 'SHOW SLAVE STATUS');
  return { row, syntax: 'SLAVE' };
}

async function runReplicaCommand(replicaPool, action) {
  const replicaSql = `${action} REPLICA`;
  const slaveSql = `${action} SLAVE`;

  try {
    await replicaPool.query(replicaSql);
    return replicaSql;
  } catch (error) {
    if (!/syntax|right syntax|unknown/i.test(error.message)) {
      throw error;
    }

    await replicaPool.query(slaveSql);
    return slaveSql;
  }
}

function getField(row, names) {
  for (const name of names) {
    if (row?.[name] !== undefined && row?.[name] !== null) {
      return row[name];
    }
  }

  return null;
}

function statusSummary(status) {
  const row = status.row ?? {};
  const ioRunning = getField(row, ['Replica_IO_Running', 'Slave_IO_Running']);
  const sqlRunning = getField(row, ['Replica_SQL_Running', 'Slave_SQL_Running']);
  const ioError = getField(row, ['Last_IO_Error']);
  const sqlError = getField(row, ['Last_SQL_Error']);
  const sqlErrno = getField(row, ['Last_SQL_Errno']);
  const ioErrno = getField(row, ['Last_IO_Errno']);
  const secondsBehind = getField(row, ['Seconds_Behind_Source', 'Seconds_Behind_Master']);
  const sourceHost = getField(row, ['Source_Host', 'Master_Host']);
  const sourceLogFile = getField(row, ['Source_Log_File', 'Master_Log_File']);
  const readPosition = getField(row, ['Read_Source_Log_Pos', 'Read_Master_Log_Pos']);
  const execLogFile = getField(row, ['Relay_Source_Log_File', 'Relay_Master_Log_File']);
  const execPosition = getField(row, ['Exec_Source_Log_Pos', 'Exec_Master_Log_Pos']);

  return {
    syntax: status.syntax,
    ioRunning,
    sqlRunning,
    secondsBehind,
    sourceHost,
    sourceLogFile,
    readPosition,
    execLogFile,
    execPosition,
    ioErrno,
    sqlErrno,
    ioError: ioError || '',
    sqlError: sqlError || ''
  };
}

function isYes(value) {
  return String(value ?? '').toLowerCase() === 'yes';
}

function isHealthy(summary) {
  return isYes(summary.ioRunning)
    && isYes(summary.sqlRunning)
    && !summary.ioError
    && !summary.sqlError;
}

function isCaughtUp(summary) {
  return summary.secondsBehind !== null
    && summary.secondsBehind !== undefined
    && Number.parseInt(summary.secondsBehind, 10) === 0;
}

function parseMissingTable(summary) {
  const text = `${summary.sqlError}\n${summary.ioError}`;
  const match = text.match(/Table '([^'.]+)\.([^']+)' doesn't exist/i);

  if (!match) {
    return null;
  }

  return {
    database: match[1],
    table: match[2]
  };
}

function parseTableFromError(summary) {
  const text = `${summary.sqlError}\n${summary.ioError}`;
  const quoted = text.match(/table '([^'.]+)\.([^']+)'/i);

  if (quoted) {
    return {
      database: quoted[1],
      table: quoted[2]
    };
  }

  const plain = text.match(/(?:on table|table)\s+([^\s'.]+)\.([^\s';]+)/i);

  if (plain) {
    return {
      database: plain[1].replaceAll('`', ''),
      table: plain[2].replaceAll('`', '')
    };
  }

  return null;
}

function classify(summary) {
  const text = `${summary.ioError}\n${summary.sqlError}`.trim();

  if (!text && (!isYes(summary.ioRunning) || !isYes(summary.sqlRunning))) {
    return {
      type: 'stopped',
      risk: 'low',
      action: 'start',
      reason: 'replication is stopped without a recorded SQL or IO error'
    };
  }

  if (/duplicate entry|errno:\s*1062|error_code:\s*1062/i.test(text)) {
    return {
      type: 'duplicate_entry',
      risk: 'medium',
      action: 'skip_event',
      reason: 'replica SQL thread stopped on a duplicate key event'
    };
  }

  if (/could not execute (write_rows|update_rows|delete_rows)|handler error|HA_ERR/i.test(text)) {
    return {
      type: 'row_event_failed',
      risk: 'medium',
      action: 'skip_event',
      reason: 'replica SQL thread stopped on a row event'
    };
  }

  if (/Column \d+ of table .* cannot be converted|Column count doesn't match|errno:\s*1677/i.test(text)) {
    return {
      type: 'column_definition_mismatch',
      risk: 'high',
      action: 'sync_table_columns',
      reason: 'replica table columns do not match the primary event stream',
      table: parseTableFromError(summary)
    };
  }

  if (/relay log|could not parse relay log|corrupt/i.test(text)) {
    return {
      type: 'relay_log',
      risk: 'high',
      action: 'reset_relay',
      reason: 'relay log appears damaged or unreadable'
    };
  }

  if (/table .* doesn't exist|unknown column|column .* cannot be null|data too long|incorrect .* value|errno:\s*1054|errno:\s*1146/i.test(text)) {
    const missingTable = parseMissingTable(summary);

    if (missingTable) {
      return {
        type: 'missing_table',
        risk: 'high',
        action: 'create_missing_table',
        reason: 'replica is missing a table referenced by the primary event stream',
        missingTable
      };
    }

    return {
      type: 'schema_or_data_mismatch',
      risk: 'high',
      action: 'manual',
      reason: 'replica schema or stored data does not match the primary event stream'
    };
  }

  if (/access denied|authentication|connecting to source|connecting to master|can't connect|connection refused|server has gone away/i.test(text)) {
    return {
      type: 'connection_or_auth',
      risk: 'high',
      action: 'manual',
      reason: 'replica cannot connect to the primary or lacks permission'
    };
  }

  return {
    type: 'unknown',
    risk: 'high',
    action: 'manual',
    reason: text || 'replication is unhealthy but did not expose a known repair pattern'
  };
}

async function checkDatabaseExists(pool, database) {
  const row = await queryFirst(
    pool,
    'SELECT SCHEMA_NAME AS schemaName FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?',
    [database]
  );

  return Boolean(row);
}

async function listUserDatabases(pool) {
  return pool.query(`
    SELECT SCHEMA_NAME AS databaseName
    FROM INFORMATION_SCHEMA.SCHEMATA
    WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
    ORDER BY SCHEMA_NAME
  `);
}

function compareDatabaseLists(primaryRows, replicaRows) {
  const primaryDatabases = primaryRows.map((row) => row.databaseName);
  const replicaDatabases = replicaRows.map((row) => row.databaseName);
  const primarySet = new Set(primaryDatabases);
  const replicaSet = new Set(replicaDatabases);

  return {
    primaryCount: primaryDatabases.length,
    replicaCount: replicaDatabases.length,
    missingOnReplica: primaryDatabases.filter((database) => !replicaSet.has(database)),
    extraOnReplica: replicaDatabases.filter((database) => !primarySet.has(database))
  };
}

async function listBaseTables(pool, database) {
  return pool.query(
    `
      SELECT TABLE_NAME AS tableName
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = ?
        AND TABLE_TYPE = 'BASE TABLE'
      ORDER BY TABLE_NAME
    `,
    [database]
  );
}

async function getCreateDatabaseSql(pool, database) {
  const row = await queryFirst(pool, `SHOW CREATE DATABASE ${quoteMariaIdentifier(database)}`);
  const sql = row?.['Create Database'];

  if (!sql) {
    throw new Error(`Unable to read CREATE DATABASE for ${database}`);
  }

  return sql.replace(/^CREATE DATABASE\s+/i, 'CREATE DATABASE IF NOT EXISTS ');
}

async function getCreateTableSql(pool, database, table) {
  const row = await queryFirst(pool, `SHOW CREATE TABLE ${quoteMariaIdentifier(database)}.${quoteMariaIdentifier(table)}`);
  const sql = row?.['Create Table'];

  if (!sql) {
    throw new Error(`Unable to read CREATE TABLE for ${database}.${table}`);
  }

  return stripForeignKeys(sql.replace(
    /^CREATE TABLE\s+`([^`]+)`/i,
    `CREATE TABLE IF NOT EXISTS ${quoteMariaIdentifier(database)}.${quoteMariaIdentifier(table)}`
  ));
}

function parseCreateTableColumnDefinitions(sql) {
  const columns = [];

  for (const line of sql.split('\n')) {
    const trimmed = line.trim().replace(/,\s*$/, '');
    const match = trimmed.match(/^`((?:``|[^`])+)`\s+(.+)$/);

    if (!match) {
      continue;
    }

    const columnName = match[1].replaceAll('``', '`');
    columns.push({
      columnName,
      definition: `${quoteMariaIdentifier(columnName)} ${match[2]}`
    });
  }

  return columns;
}

async function getCreateTableColumnDefinitions(pool, database, table) {
  const row = await queryFirst(pool, `SHOW CREATE TABLE ${quoteMariaIdentifier(database)}.${quoteMariaIdentifier(table)}`);
  const sql = row?.['Create Table'];

  if (!sql) {
    throw new Error(`Unable to read CREATE TABLE for ${database}.${table}`);
  }

  return parseCreateTableColumnDefinitions(sql);
}

async function listColumns(pool, database, table) {
  return pool.query(
    `
      SELECT COLUMN_NAME AS columnName, COLUMN_TYPE AS columnType, IS_NULLABLE AS isNullable,
             COLUMN_DEFAULT AS columnDefault, EXTRA AS extra, ORDINAL_POSITION AS ordinalPosition
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
      ORDER BY ORDINAL_POSITION
    `,
    [database, table]
  );
}

function columnSignature(column) {
  return [
    column.columnType,
    column.isNullable,
    column.columnDefault === null ? '<NULL>' : String(column.columnDefault),
    column.extra
  ].join('|');
}

async function syncTableColumns(primaryPool, replicaPool, database, table) {
  const [primaryColumns, replicaColumns, primaryDefinitions] = await Promise.all([
    listColumns(primaryPool, database, table),
    listColumns(replicaPool, database, table),
    getCreateTableColumnDefinitions(primaryPool, database, table)
  ]);
  const replicaByName = new Map(replicaColumns.map((column) => [column.columnName, column]));
  const definitionByName = new Map(primaryDefinitions.map((column) => [column.columnName, column.definition]));
  const changes = [];
  let previousColumn = null;

  for (const primaryColumn of primaryColumns) {
    const definition = definitionByName.get(primaryColumn.columnName);

    if (!definition) {
      previousColumn = primaryColumn.columnName;
      continue;
    }

    const replicaColumn = replicaByName.get(primaryColumn.columnName);

    if (!replicaColumn) {
      const positionSql = previousColumn
        ? ` AFTER ${quoteMariaIdentifier(previousColumn)}`
        : ' FIRST';
      const sql = `ALTER TABLE ${quoteMariaIdentifier(database)}.${quoteMariaIdentifier(table)} ADD COLUMN ${definition}${positionSql}`;
      await replicaPool.query(sql);
      changes.push({ action: 'add_column', column: primaryColumn.columnName, sql });
    } else if (columnSignature(primaryColumn) !== columnSignature(replicaColumn)) {
      const sql = `ALTER TABLE ${quoteMariaIdentifier(database)}.${quoteMariaIdentifier(table)} MODIFY COLUMN ${definition}`;
      await replicaPool.query(sql);
      changes.push({ action: 'modify_column', column: primaryColumn.columnName, sql });
    }

    previousColumn = primaryColumn.columnName;
  }

  return {
    database,
    table,
    changes
  };
}

function stripForeignKeys(sql) {
  const lines = sql.split('\n').filter((line) => {
    const normalized = line.trim();
    return !/^CONSTRAINT\s+.*\s+FOREIGN KEY\s/i.test(normalized)
      && !/^FOREIGN KEY\s/i.test(normalized);
  });
  const closingIndex = lines.findIndex((line) => /^\)\s*/.test(line.trim()));

  if (closingIndex > 0) {
    lines[closingIndex - 1] = lines[closingIndex - 1].replace(/,\s*$/, '');
  }

  return lines.join('\n');
}

async function cloneDatabaseDefinition(primaryPool, replicaPool, database) {
  const sql = await getCreateDatabaseSql(primaryPool, database);
  await replicaPool.query(sql);
  return sql;
}

async function cloneTableDefinition(primaryPool, replicaPool, database, table) {
  await cloneDatabaseDefinition(primaryPool, replicaPool, database);
  const sql = await getCreateTableSql(primaryPool, database, table);
  await replicaPool.query(sql);
  return sql;
}

async function cloneDatabaseSchema(primaryPool, replicaPool, database) {
  await cloneDatabaseDefinition(primaryPool, replicaPool, database);
  const tables = await listBaseTables(primaryPool, database);
  const createdTables = [];

  for (const row of tables) {
    const table = row.tableName;
    await cloneTableDefinition(primaryPool, replicaPool, database, table);
    createdTables.push(table);
  }

  return {
    database,
    tableCount: createdTables.length,
    tables: createdTables
  };
}

async function collectServerInfo(pool) {
  return queryFirst(pool, `
      SELECT
        @@hostname AS hostname,
        @@server_id AS serverId,
        @@read_only AS readOnly,
        @@log_bin AS logBin,
        VERSION() AS version
    `);
}

async function collectServerInfoWithLabel(label, pool, config) {
  try {
    return await collectServerInfo(pool);
  } catch (error) {
    error.message = `${label} MariaDB connection failed (${config.host}:${config.port}): ${error.message}`;
    throw error;
  }
}

async function wait(ms) {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function applyRepair({ primaryPool, replicaPool, diagnosis, summary, options }) {
  if (diagnosis.action === 'start') {
    return { command: await runReplicaCommand(replicaPool, 'START') };
  }

  if (diagnosis.action === 'create_missing_table') {
    const missingTable = parseMissingTable(summary);

    if (!missingTable) {
      return {
        skipped: true,
        reason: 'could not parse missing table name from replication error'
      };
    }

    const stopCommand = await runReplicaCommand(replicaPool, 'STOP');
    await cloneTableDefinition(primaryPool, replicaPool, missingTable.database, missingTable.table);
    const startCommand = await runReplicaCommand(replicaPool, 'START');

    return {
      command: `${stopCommand}; CREATE TABLE IF NOT EXISTS ${missingTable.database}.${missingTable.table}; ${startCommand}`,
      missingTable
    };
  }

  if (diagnosis.action === 'sync_table_columns') {
    const targetTable = diagnosis.table ?? parseTableFromError(summary);

    if (!targetTable) {
      return {
        skipped: true,
        reason: 'could not parse table name from column mismatch error'
      };
    }

    const stopCommand = await runReplicaCommand(replicaPool, 'STOP');
    const syncResult = await syncTableColumns(primaryPool, replicaPool, targetTable.database, targetTable.table);
    const startCommand = await runReplicaCommand(replicaPool, 'START');

    return {
      command: `${stopCommand}; ALTER TABLE ${targetTable.database}.${targetTable.table} sync columns; ${startCommand}`,
      syncResult
    };
  }

  if (diagnosis.action === 'skip_event') {
    if (!options.allowSkipEvent) {
      return {
        skipped: true,
        reason: 'pass --allow-skip-event to skip exactly one failed replication event'
      };
    }

    const stopCommand = await runReplicaCommand(replicaPool, 'STOP');
    await replicaPool.query('SET GLOBAL sql_slave_skip_counter = 1');
    const startCommand = await runReplicaCommand(replicaPool, 'START');
    return { command: `${stopCommand}; SET GLOBAL sql_slave_skip_counter = 1; ${startCommand}` };
  }

  if (diagnosis.action === 'reset_relay') {
    if (!options.allowResetRelay) {
      return {
        skipped: true,
        reason: 'pass --allow-reset-relay to reset local relay logs'
      };
    }

    const stopCommand = await runReplicaCommand(replicaPool, 'STOP');
    await runReplicaCommand(replicaPool, 'RESET');
    const startCommand = await runReplicaCommand(replicaPool, 'START');
    return { command: `${stopCommand}; RESET ${diagnosis.syntax ?? 'SLAVE'}; ${startCommand}` };
  }

  return { skipped: true, reason: diagnosis.reason };
}

async function main() {
  program
    .argument('[database]', 'MariaDB database to verify; omit with --all to check the whole instance', '')
    .option('--all', 'check the whole MariaDB replica instance instead of one database')
    .option('--check', 'only check replica state')
    .option('--repair', 'repeat low-risk repairs until replication is healthy or blocked')
    .option('--allow-skip-event', 'allow skipping one failed SQL replication event per repair round')
    .option('--allow-reset-relay', 'allow resetting local relay logs when relay-log corruption is detected')
    .option('--until-caught-up', 'keep checking and repairing until Seconds_Behind is 0')
    .option('--max-rounds <count>', 'maximum repair rounds', '20')
    .option('--wait-ms <ms>', 'milliseconds to wait after each repair action', '3000');

  program.parse(process.argv);

  const options = program.opts();
  const baseConfig = loadConfig();
  const selectedDatabase = normalizeDatabaseName(program.args[0]);
  const checkAllDatabases = options.all || !selectedDatabase;
  const database = checkAllDatabases ? null : selectedDatabase;
  const scopeName = checkAllDatabases ? 'all' : database;
  const maxRounds = Number.parseInt(options.maxRounds, 10);
  const waitMs = Number.parseInt(options.waitMs, 10);

  if (!baseConfig.mariadbPrimary.host) {
    throw new Error('MARIADB_PRIMARY_HOST is required for replica repair checks');
  }

  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error('--max-rounds must be a positive integer');
  }

  if (!Number.isInteger(waitMs) || waitMs < 0) {
    throw new Error('--wait-ms must be a non-negative integer');
  }

  const logFile = path.join('logs', `mariadb-replica-repair-${scopeName}-${timestamp()}.jsonl`);
  await mkdir('logs', { recursive: true });

  const primaryPool = createPool(baseConfig.mariadbPrimary);
  const replicaPool = createPool(baseConfig.mariadb);

  try {
    const primaryInfo = await collectServerInfoWithLabel('primary', primaryPool, baseConfig.mariadbPrimary);
    const replicaInfo = await collectServerInfoWithLabel('replica', replicaPool, baseConfig.mariadb);
    const databaseCheck = checkAllDatabases
      ? compareDatabaseLists(
        await listUserDatabases(primaryPool),
        await listUserDatabases(replicaPool)
      )
      : {
        database,
        primaryExists: await checkDatabaseExists(primaryPool, database),
        replicaExists: await checkDatabaseExists(replicaPool, database)
      };

    const environment = {
      scope: checkAllDatabases ? 'all' : 'database',
      database,
      databaseCheck,
      primary: {
        host: baseConfig.mariadbPrimary.host,
        port: baseConfig.mariadbPrimary.port,
        info: primaryInfo
      },
      replica: {
        host: baseConfig.mariadb.host,
        port: baseConfig.mariadb.port,
        info: replicaInfo
      }
    };

    console.log(stringify({ logFile, environment }));
    await writeLog(logFile, { event: 'environment', environment });

    if (!checkAllDatabases && (!databaseCheck.primaryExists || !databaseCheck.replicaExists)) {
      throw new Error(`Database ${database} must exist on both primary and replica before repair`);
    }

    if (options.repair && !options.check && checkAllDatabases && databaseCheck.missingOnReplica.length > 0) {
      const clonedSchemas = [];

      for (const missingDatabase of databaseCheck.missingOnReplica) {
        const clonedSchema = await cloneDatabaseSchema(primaryPool, replicaPool, missingDatabase);
        clonedSchemas.push(clonedSchema);
      }

      await writeLog(logFile, { event: 'pre_repair_missing_databases', clonedSchemas });
      console.log(stringify({ status: 'pre_repair_missing_databases', clonedSchemas }));
    }

    let finalSummary = null;

    for (let round = 1; round <= maxRounds; round += 1) {
      const status = await queryStatus(replicaPool);

      if (!status.row) {
        const message = 'Replica status is empty. This MariaDB instance does not appear to be configured as a replica.';
        await writeLog(logFile, { event: 'blocked', round, message });
        console.log(stringify({ round, status: 'blocked', message }));
        process.exitCode = 2;
        return;
      }

      const summary = statusSummary(status);
      finalSummary = summary;
      await writeLog(logFile, { event: 'status', round, summary });

      if (isHealthy(summary)) {
        if (options.untilCaughtUp && !isCaughtUp(summary)) {
          const catchingUp = {
            round,
            status: 'catching_up',
            secondsBehind: summary.secondsBehind,
            summary
          };
          await writeLog(logFile, { event: 'catching_up', ...catchingUp });
          console.log(stringify(catchingUp));
          await wait(waitMs);
          continue;
        }

        console.log(stringify({ round, status: 'healthy', summary }));
        return;
      }

      const diagnosis = classify(summary);
      diagnosis.syntax = summary.syntax;
      await writeLog(logFile, { event: 'diagnosis', round, diagnosis });
      console.log(stringify({ round, status: 'unhealthy', summary, diagnosis }));

      if (!options.repair || options.check) {
        process.exitCode = 1;
        return;
      }

      const repairResult = await applyRepair({
        primaryPool,
        replicaPool,
        diagnosis,
        summary,
        options: {
          allowSkipEvent: options.allowSkipEvent,
          allowResetRelay: options.allowResetRelay
        }
      });

      await writeLog(logFile, { event: 'repair', round, diagnosis, repairResult });
      console.log(stringify({ round, repairResult }));

      if (repairResult.skipped) {
        process.exitCode = 2;
        return;
      }

      await wait(waitMs);
    }

    await writeLog(logFile, { event: 'max_rounds_reached', maxRounds, finalSummary });
    console.log(stringify({ status: 'max_rounds_reached', maxRounds, finalSummary }));
    process.exitCode = 3;
  } finally {
    await Promise.allSettled([
      primaryPool.end(),
      replicaPool.end()
    ]);
  }
}

main().catch((error) => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
