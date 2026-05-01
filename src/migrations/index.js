import { listBaseTables, listColumns, listForeignKeys } from '../schema/mariadb.js';
import { createForeignKey, ensureSchema, listTableColumnTypes, truncateTables } from '../schema/postgres.js';
import { migrateTable } from './table.js';
import { applyPostgresGrants } from '../db/postgres-privileges.js';
import { mariaQualifiedName, quoteMariaIdentifier } from '../utils/sql.js';

function orderTablesForForeignKeys(tables, foreignKeys) {
  const selected = new Set(tables);
  const dependencies = new Map(tables.map((tableName) => [tableName, new Set()]));

  for (const foreignKey of foreignKeys) {
    if (!selected.has(foreignKey.tableName) || !selected.has(foreignKey.referencedTableName)) {
      continue;
    }

    if (foreignKey.tableName !== foreignKey.referencedTableName) {
      dependencies.get(foreignKey.tableName)?.add(foreignKey.referencedTableName);
    }
  }

  const ordered = [];
  const remaining = new Set(tables);

  while (remaining.size > 0) {
    const ready = [...remaining].filter((tableName) => {
      const tableDependencies = dependencies.get(tableName) ?? new Set();
      return [...tableDependencies].every((dependency) => !remaining.has(dependency));
    });

    if (ready.length === 0) {
      ordered.push(...remaining);
      break;
    }

    for (const tableName of ready) {
      ordered.push(tableName);
      remaining.delete(tableName);
    }
  }

  return ordered;
}

async function truncateDataOnlyTables(postgresPool, schema, tables, logger) {
  const client = await postgresPool.connect();

  try {
    await client.query('BEGIN');
    await truncateTables(client, schema, tables);
    await client.query('COMMIT');
    logger.info({ schema, tables: tables.length }, 'Target table data truncated before data-only load');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function isIntegerColumn(column) {
  return ['tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint', 'year'].includes(column.dataType);
}

async function hasNonBooleanValues(mariaDbPool, database, tableName, columnName) {
  const rows = await mariaDbPool.query(
    `
      SELECT 1 AS hasRows
      FROM ${mariaQualifiedName(database, tableName)}
      WHERE ${quoteMariaIdentifier(columnName)} IS NOT NULL
        AND ${quoteMariaIdentifier(columnName)} NOT IN (0, 1)
      LIMIT 1
    `
  );

  return rows.length > 0;
}

async function assertDataOnlyCompatibleSchema({ mariaDbPool, postgresPool, config, tables }) {
  const schema = config.migration.postgresSchema;
  const postgresClient = await postgresPool.connect();

  try {
    const mismatches = [];

    for (const tableName of tables) {
      const [sourceColumns, targetColumns] = await Promise.all([
        listColumns(mariaDbPool, config.mariadb.database, tableName),
        listTableColumnTypes(postgresClient, schema, tableName)
      ]);
      const targetByName = new Map(targetColumns.map((column) => [column.columnName, column]));

      for (const sourceColumn of sourceColumns) {
        const targetColumn = targetByName.get(sourceColumn.columnName);

        if (!targetColumn || targetColumn.udtName !== 'bool' || !isIntegerColumn(sourceColumn)) {
          continue;
        }

        if (await hasNonBooleanValues(mariaDbPool, config.mariadb.database, tableName, sourceColumn.columnName)) {
          mismatches.push(`${schema}.${tableName}.${sourceColumn.columnName}`);
        }
      }
    }

    if (mismatches.length > 0) {
      throw new Error(
        `Data-only schema mismatch: source integer columns contain values other than 0/1 but target columns are boolean: ${mismatches.join(', ')}`
      );
    }
  } finally {
    postgresClient.release();
  }
}

async function createForeignKeys({ mariaDbPool, postgresPool, logger, config, tables }) {
  const schema = config.migration.postgresSchema;
  const foreignKeys = await listForeignKeys(mariaDbPool, config.mariadb.database, tables);

  if (config.migration.dryRun) {
    logger.info({ foreignKeys: foreignKeys.length }, 'Dry run: foreign keys inspected');
    return;
  }

  for (const foreignKey of foreignKeys) {
    try {
      await createForeignKey(postgresPool, schema, foreignKey);
      logger.info(
        {
          tableName: foreignKey.tableName,
          constraintName: foreignKey.name,
          referencedTableName: foreignKey.referencedTableName
        },
        'Foreign key constraint created'
      );
    } catch (error) {
      try {
        await createForeignKey(postgresPool, schema, foreignKey, { notValid: true });
        logger.warn(
          {
            tableName: foreignKey.tableName,
            constraintName: foreignKey.name,
            referencedTableName: foreignKey.referencedTableName,
            error: error.message
          },
          'Foreign key validation failed; NOT VALID constraint created'
        );
      } catch (fallbackError) {
        logger.warn(
          {
            tableName: foreignKey.tableName,
            constraintName: foreignKey.name,
            referencedTableName: foreignKey.referencedTableName,
            error: error.message,
            fallbackError: fallbackError.message
          },
          'Foreign key constraint skipped'
        );
      }
    }
  }
}

export async function runMigrations({ mariaDbPool, postgresPool, logger, config }) {
  logger.info(
    {
      batchSize: config.batchSize,
      schema: config.migration.postgresSchema,
      selectedTables: config.migration.tables,
      createForeignKeys: config.migration.createForeignKeys,
      dataOnly: config.migration.dataOnly,
      dryRun: config.migration.dryRun
    },
    'Starting migration'
  );

  try {
    let tables = await listBaseTables(
      mariaDbPool,
      config.mariadb.database,
      config.migration.tables
    );

    if (config.migration.startAtTable) {
      const startIndex = tables.indexOf(config.migration.startAtTable);

      if (startIndex === -1) {
        logger.warn({ startAtTable: config.migration.startAtTable }, 'Start table was not found');
        tables = [];
      } else {
        tables = tables.slice(startIndex);
      }
    }

    if (config.migration.startAfterTable) {
      const startIndex = tables.indexOf(config.migration.startAfterTable);

      if (startIndex === -1) {
        logger.warn({ startAfterTable: config.migration.startAfterTable }, 'Start-after table was not found');
        tables = [];
      } else {
        tables = tables.slice(startIndex + 1);
      }
    }

    if (tables.length === 0) {
      logger.warn('No tables matched migration settings');
      return;
    }

    const foreignKeys = await listForeignKeys(mariaDbPool, config.mariadb.database, tables);

    if (config.migration.dataOnly) {
      tables = orderTablesForForeignKeys(tables, foreignKeys);
      logger.info({ tables }, 'Data-only table load order resolved');

      if (!config.migration.dryRun) {
        await assertDataOnlyCompatibleSchema({
          mariaDbPool,
          postgresPool,
          config,
          tables
        });

        await truncateDataOnlyTables(
          postgresPool,
          config.migration.postgresSchema,
          tables,
          logger
        );
      }
    }

    if (config.migration.createSchema && !config.migration.dryRun && !config.migration.dataOnly) {
      await ensureSchema(postgresPool, config.migration.postgresSchema);
    }

    for (const tableName of tables) {
      await migrateTable({
        mariaDbPool,
        postgresPool,
        config,
        tableName,
        logger: logger.child({ tableName })
      });
    }

    if (config.migration.createForeignKeys && !config.migration.dataOnly) {
      await createForeignKeys({
        mariaDbPool,
        postgresPool,
        logger,
        config,
        tables
      });
    }

    if (!config.migration.dataOnly) {
      await applyPostgresGrants({ postgresPool, config, logger });
    }

    logger.info('Migration completed');
  } finally {
    await mariaDbPool.end();
    await postgresPool.end();
  }
}
