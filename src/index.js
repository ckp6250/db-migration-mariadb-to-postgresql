import { Command } from 'commander';
import pino from 'pino';
import { loadConfig } from './config.js';
import { createMariaDbPool, checkMariaDbConnection } from './db/mariadb.js';
import { createPostgresPool, checkPostgresConnection, ensurePostgresDatabase } from './db/postgres.js';
import { applyPostgresGrants } from './db/postgres-privileges.js';
import { runMigrations } from './migrations/index.js';
import { migrateComments } from './migrations/comment.js';
import { migrateRoutines, migrateRoutineStubs } from './migrations/routine.js';
import { migrateTriggers } from './migrations/trigger.js';
import { migrateViews } from './migrations/view.js';

function mergeMigrationOptions(config, options = {}) {
  const selectedTables = options.table
    ? options.table.split(',').map((value) => value.trim()).filter(Boolean)
    : options.tables
      ? options.tables.split(',').map((value) => value.trim()).filter(Boolean)
      : config.migration.tables;

  return {
    ...config,
    batchSize: options.batchSize ? Number.parseInt(options.batchSize, 10) : config.batchSize,
    mariadb: {
      ...config.mariadb,
      database: options.database ?? config.mariadb.database
    },
    postgres: {
      ...config.postgres,
      database: options.database ?? config.postgres.database
    },
    migration: {
      ...config.migration,
      tables: selectedTables,
      startAtTable: options.startAt ?? config.migration.startAtTable,
      startAfterTable: options.startAfter ?? config.migration.startAfterTable,
      postgresSchema: options.schema ?? config.migration.postgresSchema,
      createSchema: options.createSchema ?? config.migration.createSchema,
      truncateBeforeLoad: options.truncate ?? config.migration.truncateBeforeLoad,
      dataOnly: options.dataOnly ?? config.migration.dataOnly,
      createForeignKeys: options.foreignKeys ?? config.migration.createForeignKeys,
      dryRun: options.dryRun ?? config.migration.dryRun,
      useCopy: options.copy ?? config.migration.useCopy
    }
  };
}

function createContext(options = {}) {
  const config = loadConfig();
  const mergedConfig = mergeMigrationOptions(config, options);
  const logger = pino({ level: mergedConfig.logLevel });
  const mariaDbPool = createMariaDbPool(mergedConfig.mariadb);
  const postgresPool = createPostgresPool(mergedConfig.postgres);

  return {
    config: mergedConfig,
    logger,
    mariaDbPool,
    postgresPool
  };
}

function createPostgresOnlyContext(options = {}) {
  const config = loadConfig();
  const mergedConfig = mergeMigrationOptions(config, options);
  const logger = pino({ level: mergedConfig.logLevel });
  const postgresPool = createPostgresPool(mergedConfig.postgres);

  return {
    config: mergedConfig,
    logger,
    postgresPool
  };
}

async function closeContext({ mariaDbPool, postgresPool }) {
  await Promise.allSettled([
    mariaDbPool.end(),
    postgresPool.end()
  ]);
}

async function closePostgresOnlyContext({ postgresPool }) {
  await postgresPool.end();
}

async function checkConnections() {
  const context = createContext();

  try {
    const [mariaDbOk, postgresOk] = await Promise.all([
      checkMariaDbConnection(context.mariaDbPool),
      checkPostgresConnection(context.postgresPool)
    ]);

    context.logger.info({ mariaDbOk, postgresOk }, 'Connection check completed');
  } finally {
    await closeContext(context);
  }
}

async function migrate(options) {
  const context = createContext(options);

  try {
    if (!context.config.migration.dryRun && !context.config.migration.dataOnly) {
      await ensurePostgresDatabase(context.config.postgres, context.logger);
    }

    await runMigrations(context);
  } catch (error) {
    await closeContext(context);
    throw error;
  }
}

async function views(options) {
  const context = createContext(options);

  try {
    if (!context.config.migration.dryRun) {
      await ensurePostgresDatabase(context.config.postgres, context.logger);
    }

    await migrateViews(context);
  } catch (error) {
    await closeContext(context);
    throw error;
  }
}

async function routines(options) {
  const context = createContext(options);

  try {
    if (!context.config.migration.dryRun) {
      await ensurePostgresDatabase(context.config.postgres, context.logger);
    }

    await migrateRoutines(context);
  } catch (error) {
    await closeContext(context);
    throw error;
  }
}

async function routineStubs(options) {
  const context = createContext(options);

  try {
    if (!context.config.migration.dryRun) {
      await ensurePostgresDatabase(context.config.postgres, context.logger);
    }

    await migrateRoutineStubs(context);
  } catch (error) {
    await closeContext(context);
    throw error;
  }
}

async function triggers(options) {
  const context = createContext(options);

  try {
    if (!context.config.migration.dryRun) {
      await ensurePostgresDatabase(context.config.postgres, context.logger);
    }

    await migrateTriggers(context);
  } catch (error) {
    await closeContext(context);
    throw error;
  }
}

async function grant(options) {
  const context = createPostgresOnlyContext(options);

  try {
    await ensurePostgresDatabase(context.config.postgres, context.logger);
    await applyPostgresGrants({ postgresPool: context.postgresPool, config: context.config, logger: context.logger });
  } finally {
    await closePostgresOnlyContext(context);
  }
}

async function comments(options) {
  const context = createContext(options);
  const selectedTables = options.tables
    ? options.tables.split(',').map((value) => value.trim()).filter(Boolean)
    : options.table
      ? [options.table]
      : [];
  const selectedRoutines = options.routines
    ? options.routines.split(',').map((value) => value.trim()).filter(Boolean)
    : [];

  try {
    if (!context.config.migration.dryRun) {
      await ensurePostgresDatabase(context.config.postgres, context.logger);
    }

    await migrateComments({
      ...context,
      selectedTables,
      selectedRoutines
    });
  } catch (error) {
    await closeContext(context);
    throw error;
  }
}

async function migrateAll(options) {
  if (options.dataOnly) {
    await migrate({
      ...options,
      table: undefined,
      tables: options.tables
    });
    return;
  }

  await migrate({
    ...options,
    table: undefined,
    tables: options.tables
  });

  await routineStubs({
    ...options,
    table: undefined,
    tables: options.routines
  });

  await views({
    ...options,
    table: undefined,
    tables: options.views
  });

  await routines({
    ...options,
    table: undefined,
    tables: options.routines
  });

  await views({
    ...options,
    table: undefined,
    tables: options.views
  });

  await triggers({
    ...options,
    table: undefined,
    tables: options.triggers
  });

  await comments({
    ...options,
    table: undefined,
    tables: options.tables,
    routines: options.routines
  });
}

const program = new Command();

program
  .name('db-migration')
  .description('Migrate data from MariaDB to PostgreSQL')
  .version('0.1.0');

program
  .command('check')
  .description('Check MariaDB and PostgreSQL connections')
  .action(async () => {
    await checkConnections();
  });

program
  .command('migrate')
  .description('Run migration')
  .argument('[database]', 'MariaDB source database and PostgreSQL target database')
  .argument('[table]', 'MariaDB table name to migrate')
  .option('-t, --tables <tables>', 'Comma-separated MariaDB table names to migrate')
  .option('-s, --schema <schema>', 'Target PostgreSQL schema')
  .option('-b, --batch-size <size>', 'Rows per batch')
  .option('--start-at <table>', 'Start table migration at this table name in sorted order')
  .option('--start-after <table>', 'Start table migration after this table name in sorted order')
  .option('--truncate', 'Truncate target tables instead of dropping and recreating')
  .option('--data-only', 'Only reload table data; truncate selected target tables first and do not change schema objects')
  .option('--copy', 'Use PostgreSQL COPY FROM STDIN for faster bulk loads')
  .option('--no-count-total-rows', 'Skip COUNT(*) on MariaDB (reduces load, but progress has no total)')
  .option('--batch-delay-ms <ms>', 'Sleep between batches to reduce load on MariaDB (milliseconds)')
  .option('--foreign-keys', 'Create foreign key constraints after table data is loaded')
  .option('--no-create-schema', 'Do not create the PostgreSQL schema automatically')
  .option('--dry-run', 'Inspect migration plan without creating or copying data')
  .action(async (database, table, options) => {
    await migrate({ ...options, database, table });
  });

program
  .command('migrate-all')
  .description('Run table/data, view, routine, and trigger migrations')
  .argument('[database]', 'MariaDB source database and PostgreSQL target database')
  .option('-t, --tables <tables>', 'Comma-separated MariaDB table names to migrate')
  .option('-v, --views <views>', 'Comma-separated MariaDB view names to migrate')
  .option('-r, --routines <routines>', 'Comma-separated MariaDB function/procedure names to migrate')
  .option('-g, --triggers <triggers>', 'Comma-separated MariaDB trigger names to migrate')
  .option('-s, --schema <schema>', 'Target PostgreSQL schema')
  .option('-b, --batch-size <size>', 'Rows per batch')
  .option('--start-at <table>', 'Start table migration at this table name in sorted order')
  .option('--start-after <table>', 'Start table migration after this table name in sorted order')
  .option('--truncate', 'Truncate target tables instead of dropping and recreating')
  .option('--data-only', 'Only reload table data; truncate selected target tables first and do not change schema objects')
  .option('--copy', 'Use PostgreSQL COPY FROM STDIN for faster bulk loads')
  .option('--no-count-total-rows', 'Skip COUNT(*) on MariaDB (reduces load, but progress has no total)')
  .option('--batch-delay-ms <ms>', 'Sleep between batches to reduce load on MariaDB (milliseconds)')
  .option('--foreign-keys', 'Create foreign key constraints after table data is loaded')
  .option('--no-create-schema', 'Do not create the PostgreSQL schema automatically')
  .option('--dry-run', 'Inspect migration plan without creating or copying data')
  .action(async (database, options) => {
    await migrateAll({ ...options, database });
  });

program
  .command('migrate-views')
  .description('Run view migration')
  .argument('[database]', 'MariaDB source database and PostgreSQL target database')
  .argument('[view]', 'MariaDB view name to migrate')
  .option('-v, --views <views>', 'Comma-separated MariaDB view names to migrate')
  .option('-s, --schema <schema>', 'Target PostgreSQL schema')
  .option('--no-create-schema', 'Do not create the PostgreSQL schema automatically')
  .option('--dry-run', 'Inspect migration plan without creating views')
  .action(async (database, view, options) => {
    await views({ ...options, database, table: view, tables: options.views });
  });

program
  .command('migrate-routines')
  .description('Run function and procedure migration')
  .argument('[database]', 'MariaDB source database and PostgreSQL target database')
  .argument('[routine]', 'MariaDB routine name to migrate')
  .option('-r, --routines <routines>', 'Comma-separated MariaDB function/procedure names to migrate')
  .option('-s, --schema <schema>', 'Target PostgreSQL schema')
  .option('--no-create-schema', 'Do not create the PostgreSQL schema automatically')
  .option('--dry-run', 'Inspect migration plan without creating routines')
  .action(async (database, routine, options) => {
    await routines({ ...options, database, table: routine, tables: options.routines });
  });

program
  .command('migrate-triggers')
  .description('Run trigger migration')
  .argument('[database]', 'MariaDB source database and PostgreSQL target database')
  .argument('[trigger]', 'MariaDB trigger name to migrate')
  .option('-g, --triggers <triggers>', 'Comma-separated MariaDB trigger names to migrate')
  .option('-s, --schema <schema>', 'Target PostgreSQL schema')
  .option('--no-create-schema', 'Do not create the PostgreSQL schema automatically')
  .option('--dry-run', 'Inspect migration plan without creating triggers')
  .action(async (database, trigger, options) => {
    await triggers({ ...options, database, table: trigger, tables: options.triggers });
  });

program
  .command('migrate-comments')
  .description('Copy MariaDB table, column, and routine comments to PostgreSQL')
  .argument('[database]', 'MariaDB source database and PostgreSQL target database')
  .argument('[table]', 'MariaDB table name whose column comments should be copied')
  .option('-t, --tables <tables>', 'Comma-separated MariaDB table names whose column comments should be copied')
  .option('-r, --routines <routines>', 'Comma-separated MariaDB function/procedure names whose comments should be copied')
  .option('-s, --schema <schema>', 'Target PostgreSQL schema')
  .option('--no-create-schema', 'Do not create the PostgreSQL schema automatically')
  .option('--dry-run', 'Inspect comments without applying them')
  .action(async (database, table, options) => {
    await comments({ ...options, database, table });
  });

program
  .command('grant')
  .description('Grant PostgreSQL privileges to POSTGRES_GRANT_USERS')
  .argument('[database]', 'PostgreSQL target database')
  .option('-s, --schema <schema>', 'Target PostgreSQL schema')
  .action(async (database, options) => {
    await grant({ ...options, database });
  });

program
  .action(async () => {
    program.help();
  });

try {
  await program.parseAsync(process.argv);
} catch (error) {
  console.error(error.cause ?? error);
  process.exitCode = 1;
}
