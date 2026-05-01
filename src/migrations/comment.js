import { listBaseTableMetadata, listColumns, listRoutines } from '../schema/mariadb.js';
import { applyColumnComments, applyRoutineComment, applyTableComment, ensureSchema } from '../schema/postgres.js';

export async function migrateComments({ mariaDbPool, postgresPool, config, logger, selectedTables = [], selectedRoutines = [] }) {
  const database = config.mariadb.database;
  const schema = config.migration.postgresSchema;

  logger.info(
    {
      schema,
      selectedTables,
      selectedRoutines,
      dryRun: config.migration.dryRun
    },
    'Starting comment migration'
  );

  try {
    const [tables, routines] = await Promise.all([
      listBaseTableMetadata(mariaDbPool, database, selectedTables),
      listRoutines(mariaDbPool, database, selectedRoutines)
    ]);

    if (config.migration.createSchema && !config.migration.dryRun) {
      await ensureSchema(postgresPool, schema);
    }

    let commentedTables = 0;
    let commentedColumns = 0;
    let skippedTables = 0;
    let commentedRoutines = 0;

    for (const table of tables) {
      const tableName = table.tableName;
      const columns = await listColumns(mariaDbPool, database, tableName);
      const hasTableComment = table.tableComment !== null
        && table.tableComment !== undefined
        && String(table.tableComment).length > 0;
      const columnsWithComments = columns.filter((column) => (
        column.columnComment !== null
        && column.columnComment !== undefined
        && String(column.columnComment).length > 0
      ));

      if (config.migration.dryRun) {
        logger.info(
          { tableName, hasTableComment, columns: columnsWithComments.length },
          'Dry run: table comments inspected'
        );
        continue;
      }

      try {
        commentedTables += await applyTableComment(postgresPool, schema, tableName, table.tableComment);
        commentedColumns += await applyColumnComments(postgresPool, schema, tableName, columns);
      } catch (error) {
        skippedTables += 1;
        logger.warn({ tableName, error: error.message }, 'Table column comments skipped');
      }
    }

    for (const routine of routines) {
      const hasRoutineComment = routine.routineComment !== null
        && routine.routineComment !== undefined
        && String(routine.routineComment).length > 0;

      if (config.migration.dryRun) {
        logger.info(
          { routineName: routine.routineName, routineType: routine.routineType, hasRoutineComment },
          'Dry run: routine comment inspected'
        );
        continue;
      }

      commentedRoutines += await applyRoutineComment(postgresPool, schema, routine);
    }

    logger.info(
      {
        tables: tables.length,
        commentedTables,
        commentedColumns,
        skippedTables,
        routines: routines.length,
        commentedRoutines
      },
      'Comment migration completed'
    );
  } finally {
    await mariaDbPool.end();
    await postgresPool.end();
  }
}
