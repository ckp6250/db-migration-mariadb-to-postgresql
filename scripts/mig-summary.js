#!/usr/bin/env node
import { loadConfig } from '../src/config.js';
import { createMariaDbPool } from '../src/db/mariadb.js';
import { createPostgresPool } from '../src/db/postgres.js';

function toNumber(value) {
  return Number(value ?? 0);
}

function routineCount(rows, type) {
  const row = rows.find((item) => String(item.type).toUpperCase() === type);
  return toNumber(row?.count);
}

function countByName(rows) {
  const counts = new Map();

  for (const row of rows) {
    counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  }

  return counts;
}

function formatList(items) {
  return items.length === 0 ? 'none' : items.join(', ');
}

function isExpectedPostgresOnlyRoutine(name) {
  return [
    '_navicat_temp_stored_proc',
    'proc_goshen_特休進發存表',
    'proc_goshen_調休進發存表'
  ].includes(name);
}

function filterExpectedPostgresOnlyRoutines(rows, objectName) {
  if (objectName !== 'functions' && objectName !== 'procedures') {
    return rows;
  }

  return rows.filter((row) => !isExpectedPostgresOnlyRoutine(row.name));
}

function diffObjectNames(sourceRows, targetRows) {
  const sourceCounts = countByName(sourceRows);
  const targetCounts = countByName(targetRows);
  const sourceNames = new Set(sourceCounts.keys());
  const targetNames = new Set(targetCounts.keys());
  const missingInPostgres = [...sourceNames].filter((name) => !targetNames.has(name)).sort();
  const extraInPostgres = [...targetNames].filter((name) => !sourceNames.has(name)).sort();
  const duplicateInPostgres = [...targetCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([name, count]) => `${name} x${count}`)
    .sort();

  return {
    missingInPostgres,
    extraInPostgres,
    duplicateInPostgres
  };
}

async function getMariaDbCounts(pool, database) {
  const [[tables], [views], routines, [triggers]] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) AS count
       FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = ?
         AND TABLE_TYPE = 'BASE TABLE'`,
      [database]
    ),
    pool.query(
      `SELECT COUNT(*) AS count
       FROM INFORMATION_SCHEMA.VIEWS
       WHERE TABLE_SCHEMA = ?`,
      [database]
    ),
    pool.query(
      `SELECT ROUTINE_TYPE AS type, COUNT(DISTINCT ROUTINE_NAME) AS count
       FROM INFORMATION_SCHEMA.ROUTINES
       WHERE ROUTINE_SCHEMA = ?
       GROUP BY ROUTINE_TYPE`,
      [database]
    ),
    pool.query(
      `SELECT COUNT(*) AS count
       FROM INFORMATION_SCHEMA.TRIGGERS
       WHERE TRIGGER_SCHEMA = ?`,
      [database]
    )
  ]);

  return {
    tables: toNumber(tables.count),
    views: toNumber(views.count),
    functions: routineCount(routines, 'FUNCTION'),
    procedures: routineCount(routines, 'PROCEDURE'),
    triggers: toNumber(triggers.count)
  };
}

async function getMariaDbObjectNames(pool, database, objectName) {
  if (objectName === 'tables') {
    return pool.query(
      `SELECT TABLE_NAME AS name
       FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = ?
         AND TABLE_TYPE = 'BASE TABLE'
       ORDER BY TABLE_NAME`,
      [database]
    );
  }

  if (objectName === 'views') {
    return pool.query(
      `SELECT TABLE_NAME AS name
       FROM INFORMATION_SCHEMA.VIEWS
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME`,
      [database]
    );
  }

  if (objectName === 'functions' || objectName === 'procedures') {
    const routineType = objectName === 'functions' ? 'FUNCTION' : 'PROCEDURE';
    const rows = await pool.query(
      `SELECT ROUTINE_NAME AS name
       FROM INFORMATION_SCHEMA.ROUTINES
       WHERE ROUTINE_SCHEMA = ?
         AND ROUTINE_TYPE = ?
       ORDER BY ROUTINE_NAME`,
      [database, routineType]
    );

    return filterExpectedPostgresOnlyRoutines(rows, objectName);
  }

  if (objectName === 'triggers') {
    return pool.query(
      `SELECT TRIGGER_NAME AS name
       FROM INFORMATION_SCHEMA.TRIGGERS
       WHERE TRIGGER_SCHEMA = ?
       ORDER BY TRIGGER_NAME`,
      [database]
    );
  }

  throw new Error(`Unsupported object type: ${objectName}`);
}

async function getPostgresCounts(pool, schema) {
  const [tables, views, routines, triggers] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS count
       FROM information_schema.tables
       WHERE table_schema = $1
         AND table_type = 'BASE TABLE'`,
      [schema]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS count
       FROM information_schema.views
       WHERE table_schema = $1`,
      [schema]
    ),
    pool.query(
      `SELECT r.routine_type AS type, COUNT(*)::int AS count
       FROM information_schema.routines AS r
       WHERE r.specific_schema = $1
         AND r.routine_name NOT IN ('_navicat_temp_stored_proc', 'proc_goshen_特休進發存表', 'proc_goshen_調休進發存表')
         AND NOT EXISTS (
           SELECT 1
           FROM pg_trigger AS t
           JOIN pg_proc AS p ON p.oid = t.tgfoid
           JOIN pg_namespace AS n ON n.oid = p.pronamespace
           WHERE n.nspname = r.specific_schema
             AND p.proname = r.routine_name
             AND NOT t.tgisinternal
         )
       GROUP BY r.routine_type`,
      [schema]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS count
       FROM pg_trigger trigger
       JOIN pg_class relation ON relation.oid = trigger.tgrelid
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = $1
         AND NOT trigger.tgisinternal`,
      [schema]
    )
  ]);

  return {
    tables: toNumber(tables.rows[0]?.count),
    views: toNumber(views.rows[0]?.count),
    functions: routineCount(routines.rows, 'FUNCTION'),
    procedures: routineCount(routines.rows, 'PROCEDURE'),
    triggers: toNumber(triggers.rows[0]?.count)
  };
}

async function getPostgresObjectNames(pool, schema, objectName) {
  if (objectName === 'tables') {
    const result = await pool.query(
      `SELECT table_name AS name
       FROM information_schema.tables
       WHERE table_schema = $1
         AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
      [schema]
    );
    return result.rows;
  }

  if (objectName === 'views') {
    const result = await pool.query(
      `SELECT table_name AS name
       FROM information_schema.views
       WHERE table_schema = $1
       ORDER BY table_name`,
      [schema]
    );
    return result.rows;
  }

  if (objectName === 'functions' || objectName === 'procedures') {
    const routineType = objectName === 'functions' ? 'FUNCTION' : 'PROCEDURE';
    const result = await pool.query(
      `SELECT r.routine_name AS name
       FROM information_schema.routines AS r
       WHERE r.specific_schema = $1
         AND r.routine_type = $2
         AND NOT EXISTS (
           SELECT 1
           FROM pg_trigger AS t
           JOIN pg_proc AS p ON p.oid = t.tgfoid
           JOIN pg_namespace AS n ON n.oid = p.pronamespace
           WHERE n.nspname = r.specific_schema
             AND p.proname = r.routine_name
             AND NOT t.tgisinternal
         )
       ORDER BY r.routine_name`,
      [schema, routineType]
    );
    return filterExpectedPostgresOnlyRoutines(result.rows, objectName);
  }

  if (objectName === 'triggers') {
    const result = await pool.query(
      `SELECT trigger.tgname AS name
       FROM pg_trigger trigger
       JOIN pg_class relation ON relation.oid = trigger.tgrelid
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = $1
         AND NOT trigger.tgisinternal
       ORDER BY trigger.tgname`,
      [schema]
    );
    return result.rows;
  }

  throw new Error(`Unsupported object type: ${objectName}`);
}

async function getMismatchDetails({ mariaDbPool, postgresPool, database, schema, rows }) {
  const mismatchedRows = rows.filter(([, mariaDb, postgres]) => mariaDb !== postgres);
  const details = [];

  for (const [name] of mismatchedRows) {
    const [sourceRows, targetRows] = await Promise.all([
      getMariaDbObjectNames(mariaDbPool, database, name),
      getPostgresObjectNames(postgresPool, schema, name)
    ]);

    details.push({
      name,
      ...diffObjectNames(sourceRows, targetRows)
    });
  }

  return details;
}

function printComparison({ database, schema, mode, source, target, mismatchDetails = [] }) {
  const allRows = [
    ['tables', source.tables, target.tables],
    ['views', source.views, target.views],
    ['functions', source.functions, target.functions],
    ['procedures', source.procedures, target.procedures],
    ['triggers', source.triggers, target.triggers]
  ];
  const rows = mode === 'tables' ? allRows.slice(0, 1) : allRows;

  const allMatched = rows.every(([, mariaDb, postgres]) => mariaDb === postgres);

  console.log('');
  console.log('[summary]');
  console.log(`time: ${new Date().toISOString()}`);
  console.log(`mode: ${mode}`);
  console.log(`database: ${database}`);
  console.log(`postgres_schema: ${schema}`);
  console.log('');
  console.log('object       mariadb  postgres  status');
  console.log('-----------  -------  --------  ------');

  for (const [name, mariaDb, postgres] of rows) {
    const status = mariaDb === postgres ? 'OK' : 'MISMATCH';
    console.log(`${name.padEnd(11)}  ${String(mariaDb).padStart(7)}  ${String(postgres).padStart(8)}  ${status}`);
  }

  if (mismatchDetails.length > 0) {
    console.log('');
    console.log('[mismatch details]');

    for (const detail of mismatchDetails) {
      const hasNameDiff =
        detail.missingInPostgres.length > 0 || detail.extraInPostgres.length > 0;
      const note = hasNameDiff
        ? ''
        : ' (name set matches; check duplicates/overloads or shared PostgreSQL objects)';

      console.log(`${detail.name}:`);
      console.log(`  missing_in_postgres: ${formatList(detail.missingInPostgres)}${note}`);
      console.log(`  extra_in_postgres: ${formatList(detail.extraInPostgres)}${note}`);

      if (detail.duplicateInPostgres.length > 0) {
        console.log(`  duplicate_in_postgres: ${formatList(detail.duplicateInPostgres)}`);
      }
    }
  }

  console.log('');
  console.log(`overall: ${allMatched ? 'OK' : 'MISMATCH'}`);

  return allMatched;
}

async function main() {
  const database = process.argv[2];
  const mode = process.argv[3] ?? 'all';

  if (!database || !['tables', 'all'].includes(mode)) {
    console.error('Usage: node scripts/mig-summary.js <database> [tables|all]');
    process.exitCode = 2;
    return;
  }

  const config = loadConfig();
  const schema = config.migration.postgresSchema;
  const mariaDbPool = createMariaDbPool({
    ...config.mariadb,
    database,
    connectionLimit: 1
  });
  const postgresPool = createPostgresPool({
    ...config.postgres,
    database,
    max: 1
  });

  try {
    const [source, target] = await Promise.all([
      getMariaDbCounts(mariaDbPool, database),
      getPostgresCounts(postgresPool, schema)
    ]);

    const allRows = [
      ['tables', source.tables, target.tables],
      ['views', source.views, target.views],
      ['functions', source.functions, target.functions],
      ['procedures', source.procedures, target.procedures],
      ['triggers', source.triggers, target.triggers]
    ];
    const rows = mode === 'tables' ? allRows.slice(0, 1) : allRows;
    const mismatchDetails = await getMismatchDetails({
      mariaDbPool,
      postgresPool,
      database,
      schema,
      rows
    });
    const allMatched = printComparison({ database, schema, mode, source, target, mismatchDetails });
    process.exitCode = allMatched ? 0 : 1;
  } finally {
    await Promise.allSettled([
      mariaDbPool.end(),
      postgresPool.end()
    ]);
  }
}

await main();
