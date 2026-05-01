import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { getTableComment, listColumns, listIndexes, listPrimaryKeyColumns } from '../schema/mariadb.js';
import {
  addPrimaryKey,
  applyColumnComments,
  applyTableComment,
  countTableRows,
  createIndexes,
  createTable,
  disableTableTriggers,
  dropTable,
  enableTableTriggers,
  isGeneratedColumn,
  isPostgresGeneratedColumn,
  resetAutoIncrementSequences,
  truncateTable
} from '../schema/postgres.js';
import { buildPlaceholders, mariaQualifiedName, qualifiedName, quoteIdentifier, quoteMariaIdentifier } from '../utils/sql.js';
import { transformRow } from './row-transform.js';
import pgCopyStreams from 'pg-copy-streams';
import { once } from 'node:events';

const COPY_NULL = Symbol('copy-null');

function rowErrorLogFileName(database) {
  const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  return path.join('logs', `table-row-errors-${database}-${timestamp}.jsonl`);
}

async function appendRowErrorLog(filePath, entry) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(entry, jsonReplacer)}\n`);
}

function jsonReplacer(_key, value) {
  if (Buffer.isBuffer(value)) {
    return {
      type: 'Buffer',
      hex: value.toString('hex')
    };
  }

  if (typeof value === 'bigint') {
    return value.toString(10);
  }

  return value;
}

async function countMariaDbRows(mariaDbConnection, database, tableName) {
  const rows = await mariaDbConnection.query(
    `SELECT COUNT(*) AS total FROM ${mariaQualifiedName(database, tableName)}`
  );

  return Number(rows[0]?.total ?? 0);
}

function buildOrderBy(primaryKeyColumns) {
  if (primaryKeyColumns.length === 0) {
    return '';
  }

  return ` ORDER BY ${primaryKeyColumns.map(quoteMariaIdentifier).join(', ')}`;
}

function buildKeysetWhere(primaryKeyColumns, lastKeyValues) {
  if (primaryKeyColumns.length === 0 || !lastKeyValues) {
    return { whereSql: '', params: [] };
  }

  const columnsSql = primaryKeyColumns.map(quoteMariaIdentifier).join(', ');

  if (primaryKeyColumns.length === 1) {
    return {
      whereSql: ` WHERE ${columnsSql} > ?`,
      params: [lastKeyValues[0]]
    };
  }

  // MariaDB/MySQL support row constructor comparisons for lexicographic keyset pagination.
  const placeholders = primaryKeyColumns.map(() => '?').join(', ');
  return {
    whereSql: ` WHERE (${columnsSql}) > (${placeholders})`,
    params: [...lastKeyValues]
  };
}

async function readBatch(mariaDbConnection, database, tableName, columns, paginationColumns, limit, offset, lastKeyValues) {
  const columnSql = columns
    .map((column) => quoteMariaIdentifier(column.columnName))
    .join(', ');

  if (paginationColumns.length > 0) {
    const orderBy = buildOrderBy(paginationColumns);
    const { whereSql, params } = buildKeysetWhere(paginationColumns, lastKeyValues);

    return mariaDbConnection.query(
      `SELECT ${columnSql} FROM ${mariaQualifiedName(database, tableName)}${whereSql}${orderBy} LIMIT ?`,
      [...params, limit]
    );
  }

  // Fallback: OFFSET pagination is significantly slower for large tables. Prefer primary keys.
  return mariaDbConnection.query(
    `SELECT ${columnSql} FROM ${mariaQualifiedName(database, tableName)} LIMIT ? OFFSET ?`,
    [limit, offset]
  );
}

function buildSelectSql(database, tableName, columns) {
  const columnSql = columns
    .map((column) => quoteMariaIdentifier(column.columnName))
    .join(', ');

  return `SELECT ${columnSql} FROM ${mariaQualifiedName(database, tableName)}`;
}

function buildReadColumns(writeColumns, allColumns, paginationColumns) {
  const readColumns = [...writeColumns];
  const readColumnNames = new Set(readColumns.map((column) => column.columnName));
  const columnsByName = new Map(allColumns.map((column) => [column.columnName, column]));

  for (const paginationColumn of paginationColumns) {
    if (!readColumnNames.has(paginationColumn)) {
      const column = columnsByName.get(paginationColumn) ?? { columnName: paginationColumn };
      readColumns.push(column);
      readColumnNames.add(paginationColumn);
    }
  }

  return readColumns;
}

function choosePaginationColumns(primaryKeyColumns, indexes) {
  if (primaryKeyColumns.length > 0) {
    return { columns: primaryKeyColumns, source: 'primary key' };
  }

  const uniqueIndexes = indexes
    .filter((index) => index.unique && index.columns.length > 0)
    .filter((index) => index.columns.every((column) => !column.subPart));

  const autoincIdIndex = uniqueIndexes.find((index) => (
    index.columns.length === 1 && index.columns[0].name === 'autoinc_id'
  ));

  if (autoincIdIndex) {
    return { columns: ['autoinc_id'], source: `unique index ${autoincIdIndex.name}` };
  }

  const singleColumnUniqueIndex = uniqueIndexes.find((index) => index.columns.length === 1);

  if (singleColumnUniqueIndex) {
    return {
      columns: singleColumnUniqueIndex.columns.map((column) => column.name),
      source: `unique index ${singleColumnUniqueIndex.name}`
    };
  }

  const uniqueIndex = uniqueIndexes[0];

  if (uniqueIndex) {
    return {
      columns: uniqueIndex.columns.map((column) => column.name),
      source: `unique index ${uniqueIndex.name}`
    };
  }

  return { columns: [], source: 'streaming table scan' };
}

async function insertRows(postgresClient, schema, tableName, columns, rows) {
  if (rows.length === 0) {
    return;
  }

  const columnSql = columns.map((column) => quoteIdentifier(column.columnName)).join(', ');
  const placeholders = buildPlaceholders(rows.length, columns.length);
  const values = rows.flatMap((row) => transformRow(row, columns));

  await postgresClient.query(
    `INSERT INTO ${qualifiedName(schema, tableName)} (${columnSql}) VALUES ${placeholders}`,
    values
  );
}

function formatCopyValue(value, column) {
  if (value === null || value === undefined) {
    return COPY_NULL;
  }

  if (Buffer.isBuffer(value)) {
    // bytea hex format
    return `\\x${value.toString('hex')}`;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === 'boolean') {
    return value ? 't' : 'f';
  }

  if (typeof value === 'bigint') {
    return value.toString(10);
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }

  if (typeof value === 'object') {
    const dataType = String(column?.dataType ?? '').toLowerCase();

    if (['json', 'jsonb'].includes(dataType)) {
      return JSON.stringify(value);
    }

    return JSON.stringify(value);
  }

  return String(value);
}

function toCopyCsvLine(values) {
  // COPY ... FORMAT csv: quote only when needed, double internal quotes.
  // We use NULL '\N' and output \N (unquoted) for nulls.
  const escaped = values.map((raw) => {
    if (raw === COPY_NULL) {
      return '\\N';
    }

    const value = String(raw);
    if (value === '\\N') {
      // Literal "\N" must be quoted or COPY will treat it as NULL.
      return `"\\N"`;
    }

    const needsQuote = /[",\n\r]/.test(value) || value.startsWith(' ') || value.endsWith(' ');
    if (!needsQuote) {
      return value;
    }

    const quoted = value.replaceAll('"', '""');
    return `"${quoted}"`;
  });

  return `${escaped.join(',')}\n`;
}

async function copyRows(postgresClient, schema, tableName, columns, rowValues) {
  if (rowValues.length === 0) {
    return;
  }

  const { from: copyFrom } = pgCopyStreams;
  const columnSql = columns.map((column) => quoteIdentifier(column.columnName)).join(', ');
  // In PostgreSQL COPY (with standard_conforming_strings on), backslash is literal in SQL strings,
  // so '\N' means the two-character sequence backslash + N. Do not double-escape it here.
  const copySql = `COPY ${qualifiedName(schema, tableName)} (${columnSql}) FROM STDIN WITH (FORMAT csv, NULL '\\N')`;

  const stream = postgresClient.query(copyFrom(copySql));
  const done = new Promise((resolve, reject) => {
    stream.on('finish', resolve);
    stream.on('error', reject);
  });

  // Reduce write() calls: group lines into larger chunks.
  let chunk = '';
  let chunkLines = 0;

  async function flush() {
    if (!chunk) {
      return;
    }

    if (!stream.write(chunk)) {
      await once(stream, 'drain');
    }

    chunk = '';
    chunkLines = 0;
  }

  for (const values of rowValues) {
    chunk += toCopyCsvLine(values);
    chunkLines += 1;

    // Flush every ~1MB or 2000 rows, whichever comes first.
    if (chunk.length >= 1024 * 1024 || chunkLines >= 2000) {
      await flush();
    }
  }

  await flush();

  stream.end();
  await done;
}

function createProgressLogger({ logger, tableName, totalRows, tableStartedAtMs }) {
  return function logProgress(migratedRows, batchRows) {
    const elapsedSec = Math.max(0, (Date.now() - tableStartedAtMs) / 1000);
    const rowsPerSec = elapsedSec > 0 ? migratedRows / elapsedSec : null;
    const percent = typeof totalRows === 'number' && totalRows > 0
      ? (migratedRows / totalRows) * 100
      : null;

    const readableTotal = typeof totalRows === 'number' ? `/${totalRows}` : '';
    const readablePercent = percent === null ? '' : ` (${percent.toFixed(2)}%)`;
    const readableSpeed = rowsPerSec === null ? '' : ` ${Math.round(rowsPerSec)} rows/s`;

    logger.info(
      {
        tableName,
        migratedRows,
        totalRows,
        batchRows,
        elapsedSec: Math.round(elapsedSec),
        rowsPerSec: rowsPerSec === null ? null : Math.round(rowsPerSec),
        percent: percent === null ? null : Number(percent.toFixed(2))
      },
      `Progress ${tableName}: ${migratedRows}${readableTotal}${readablePercent} (+${batchRows})${readableSpeed}`
    );
  };
}

async function loadRows(postgresClient, schema, tableName, columns, rows, useCopy) {
  if (useCopy) {
    const formatted = rows.map((row) => {
      const values = transformRow(row, columns);
      return values.map((value, index) => formatCopyValue(value, columns[index]));
    });

    await copyRows(postgresClient, schema, tableName, columns, formatted);
    return rows.length;
  }

  await insertRows(postgresClient, schema, tableName, columns, rows);
  return rows.length;
}

async function loadRowsWithRowErrorLogging(postgresClient, schema, tableName, columns, rows, useCopy, rowErrorContext) {
  await postgresClient.query('SAVEPOINT batch_load');

  try {
    const loadedRows = await loadRows(postgresClient, schema, tableName, columns, rows, useCopy);
    await postgresClient.query('RELEASE SAVEPOINT batch_load');
    return loadedRows;
  } catch (error) {
    await postgresClient.query('ROLLBACK TO SAVEPOINT batch_load');
    await postgresClient.query('RELEASE SAVEPOINT batch_load');

    let loadedRows = 0;

    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex];

      await postgresClient.query('SAVEPOINT row_load');

      try {
        await insertRows(postgresClient, schema, tableName, columns, [row]);
        await postgresClient.query('RELEASE SAVEPOINT row_load');
        loadedRows += 1;
      } catch (rowError) {
        await postgresClient.query('ROLLBACK TO SAVEPOINT row_load');
        await postgresClient.query('RELEASE SAVEPOINT row_load');
        await appendRowErrorLog(rowErrorContext.errorLogFile, {
          timestamp: new Date().toISOString(),
          database: rowErrorContext.database,
          schema,
          tableName,
          rowIndex: rowErrorContext.batchStartRow + rowIndex,
          error: rowError.message,
          batchError: error.message,
          row
        });
      }
    }

    return loadedRows;
  }
}

async function migrateTableWithStreamingRead({
  mariaDbConnection,
  postgresClient,
  database,
  schema,
  tableName,
  readColumns,
  writeColumns,
  batchSize,
  useCopy,
  batchDelayMs,
  rowErrorContext,
  logProgress
}) {
  const stream = mariaDbConnection.queryStream(buildSelectSql(database, tableName, readColumns));
  let rows = [];
  let migratedRows = 0;
  let readRows = 0;

  for await (const row of stream) {
    rows.push(row);

    if (rows.length >= batchSize) {
      const loadedRows = await loadRowsWithRowErrorLogging(
        postgresClient,
        schema,
        tableName,
        writeColumns,
        rows,
        useCopy,
        { ...rowErrorContext, batchStartRow: readRows }
      );
      migratedRows += loadedRows;
      readRows += rows.length;
      logProgress(migratedRows, loadedRows);
      rows = [];

      if (batchDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, batchDelayMs));
      }
    }
  }

  if (rows.length > 0) {
    const loadedRows = await loadRowsWithRowErrorLogging(
      postgresClient,
      schema,
      tableName,
      writeColumns,
      rows,
      useCopy,
      { ...rowErrorContext, batchStartRow: readRows }
    );
    migratedRows += loadedRows;
    readRows += rows.length;
    logProgress(migratedRows, loadedRows);
  }

  return migratedRows;
}

async function migrateTableWithKeysetRead({
  mariaDbConnection,
  postgresClient,
  database,
  schema,
  tableName,
  readColumns,
  writeColumns,
  paginationColumns,
  batchSize,
  totalRows,
  useCopy,
  batchDelayMs,
  rowErrorContext,
  logProgress
}) {
  let migratedRows = 0;
  let readRows = 0;
  let lastKeyValues = null;

  while (totalRows === null || migratedRows < totalRows) {
    const rows = await readBatch(
      mariaDbConnection,
      database,
      tableName,
      readColumns,
      paginationColumns,
      batchSize,
      migratedRows,
      lastKeyValues
    );

    const loadedRows = await loadRowsWithRowErrorLogging(
      postgresClient,
      schema,
      tableName,
      writeColumns,
      rows,
      useCopy,
      { ...rowErrorContext, batchStartRow: readRows }
    );
    migratedRows += loadedRows;
    readRows += rows.length;
    logProgress(migratedRows, loadedRows);

    if (rows.length > 0) {
      const last = rows[rows.length - 1];
      lastKeyValues = paginationColumns.map((name) => last[name]);
    }

    if (rows.length === 0) {
      break;
    }

    if (batchDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, batchDelayMs));
    }
  }

  return migratedRows;
}

export async function migrateTable({ mariaDbPool, postgresPool, config, tableName, logger }) {
  const mariaDbConnection = await mariaDbPool.getConnection();
  let postgresClient;
  const database = config.mariadb.database;
  const schema = config.migration.postgresSchema;
  const rowErrorContext = {
    database,
    errorLogFile: rowErrorLogFileName(database)
  };
  let triggersDisabled = false;

  try {
    const [columns, primaryKeyColumns, indexes, tableComment] = await Promise.all([
      listColumns(mariaDbPool, database, tableName),
      listPrimaryKeyColumns(mariaDbPool, database, tableName),
      listIndexes(mariaDbPool, database, tableName),
      getTableComment(mariaDbPool, database, tableName)
    ]);

    const dataOnly = Boolean(config.migration.dataOnly);
    const totalRows = config.migration.countTotalRows
      ? await countMariaDbRows(mariaDbConnection, database, tableName)
      : null;

    logger.info({ tableName, totalRows, columns: columns.length }, 'Preparing table migration');

    const pagination = choosePaginationColumns(primaryKeyColumns, indexes);
    const writeColumns = columns.filter((column) => !isPostgresGeneratedColumn(column, columns));
    const generatedColumns = columns.filter(isGeneratedColumn);
    const readColumns = buildReadColumns(writeColumns, columns, pagination.columns);

    if (config.migration.dryRun) {
      logger.info(
        {
          tableName,
          primaryKeyColumns,
          indexes: indexes.length,
          generatedColumns: generatedColumns.map((column) => column.columnName),
          paginationColumns: pagination.columns,
          paginationSource: pagination.source
        },
        'Dry run: table inspected'
      );
      return;
    }

    postgresClient = await postgresPool.connect();
    await postgresClient.query('BEGIN');

    if (dataOnly) {
      await postgresClient.query('SAVEPOINT data_only_replication_role');
      try {
        await postgresClient.query('SET LOCAL session_replication_role = replica');
        await postgresClient.query('RELEASE SAVEPOINT data_only_replication_role');
        logger.info({ tableName }, 'Session replication role set to replica during data-only load');
      } catch (error) {
        await postgresClient.query('ROLLBACK TO SAVEPOINT data_only_replication_role');
        await postgresClient.query('RELEASE SAVEPOINT data_only_replication_role');
        logger.warn(
          { tableName, error: error.message },
          'Could not disable PostgreSQL FK/user triggers for data-only load'
        );
      }
    } else if (config.migration.truncateBeforeLoad) {
      await truncateTable(postgresClient, schema, tableName);
      await applyTableComment(postgresClient, schema, tableName, tableComment);
      await applyColumnComments(postgresClient, schema, tableName, columns);
      try {
        await disableTableTriggers(postgresClient, schema, tableName);
        triggersDisabled = true;
        logger.info({ tableName }, 'Table triggers disabled during truncate load');
      } catch (error) {
        logger.warn(
          { tableName, error: error.message },
          'Could not disable table triggers during truncate load'
        );
      }
    } else {
      await dropTable(postgresClient, schema, tableName);
      // Create without PK so inserts don't maintain the PK index on every batch.
      // We'll add the primary key after the bulk load.
      await createTable(postgresClient, schema, tableName, columns, []);
      await applyTableComment(postgresClient, schema, tableName, tableComment);
      await applyColumnComments(postgresClient, schema, tableName, columns);
    }

    const useCopy = Boolean(config.migration.useCopy);
    const batchSize = useCopy
      ? config.batchSize
      : Math.min(config.batchSize, Math.max(1, Math.floor(60000 / Math.max(1, writeColumns.length))));
    const tableStartedAtMs = Date.now();

    if (pagination.columns.length > 0) {
      logger.info(
        { tableName, paginationColumns: pagination.columns, paginationSource: pagination.source, batchSize },
        'Using keyset pagination'
      );
    } else {
      logger.warn({ tableName, batchSize }, 'No primary key found; using streaming table scan');
    }

    logger.info({ tableName, useCopy }, 'Load mode selected');
    const logProgress = createProgressLogger({ logger, tableName, totalRows, tableStartedAtMs });

    const migratedRows = pagination.columns.length > 0
      ? await migrateTableWithKeysetRead({
        mariaDbConnection,
        postgresClient,
        database,
        schema,
        tableName,
        readColumns,
        writeColumns,
        paginationColumns: pagination.columns,
        batchSize,
        totalRows,
        useCopy,
        batchDelayMs: config.migration.batchDelayMs,
        rowErrorContext,
        logProgress
      })
      : await migrateTableWithStreamingRead({
        mariaDbConnection,
        postgresClient,
        database,
        schema,
        tableName,
        readColumns,
        writeColumns,
        batchSize,
        useCopy,
        batchDelayMs: config.migration.batchDelayMs,
        rowErrorContext,
        logProgress
      });

    await resetAutoIncrementSequences(postgresClient, schema, tableName, columns);

    if (!config.migration.truncateBeforeLoad && !dataOnly) {
      await addPrimaryKey(postgresClient, schema, tableName, primaryKeyColumns);
      await createIndexes(postgresClient, schema, tableName, indexes);
    }

    if (triggersDisabled) {
      await enableTableTriggers(postgresClient, schema, tableName);
      triggersDisabled = false;
      logger.info({ tableName }, 'Table triggers re-enabled after truncate load');
    }

    const shouldVerifyRowCount = dataOnly || config.migration.countTotalRows;

    if (shouldVerifyRowCount) {
      const sourceRows = totalRows ?? await countMariaDbRows(mariaDbConnection, database, tableName);
      const targetRows = await countTableRows(postgresClient, schema, tableName);

      if (sourceRows !== targetRows) {
        throw new Error(`Row count mismatch for ${schema}.${tableName}: MariaDB=${sourceRows}, PostgreSQL=${targetRows}`);
      }

      logger.info({ tableName, sourceRows, targetRows }, 'Table row counts matched');
    }

    await postgresClient.query('COMMIT');
    logger.info({ tableName, migratedRows }, 'Table migration completed');
  } catch (error) {
    await postgresClient?.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    mariaDbConnection.release();
    postgresClient?.release();
  }
}
