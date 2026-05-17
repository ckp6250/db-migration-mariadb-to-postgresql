import * as mariadb from 'mariadb';
import pg from 'pg';
import pino from 'pino';

import { loadConfig } from '../src/config.js';
import { applyPostgresGrants } from '../src/db/postgres-privileges.js';
import { listColumns } from '../src/schema/mariadb.js';
import { mapMariaDbColumnType } from '../src/schema/type-mapping.js';
import { quoteIdentifier } from '../src/utils/sql.js';

const SOURCE_DATABASE = process.argv[2] ?? '36711644';
const TARGET_DATABASE = process.argv[3] ?? SOURCE_DATABASE;
const TARGET_SCHEMA = 'mariadb';
const TARGET_VIEW_SCHEMA = 'mariadb_views';
const SERVER_NAME = process.argv[4] ?? `mariadb_${SOURCE_DATABASE}_fdw`;

function quoteLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function quoteRole(value) {
  return value === 'PUBLIC' ? 'PUBLIC' : quoteIdentifier(value);
}

async function copySchemaPrivileges({ postgresPool, sourceSchema, targetSchema, logger }) {
  const result = await postgresPool.query(
    `
      SELECT owner_role,
             grantee,
             privilege_type,
             is_grantable
      FROM (
        SELECT owner_role.rolname AS owner_role,
               CASE
                 WHEN acl.grantee = 0 THEN 'PUBLIC'
                 ELSE grantee_role.rolname
               END AS grantee,
               acl.privilege_type,
               acl.is_grantable
        FROM pg_namespace n
        JOIN pg_roles owner_role ON owner_role.oid = n.nspowner
        CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) AS acl
        LEFT JOIN pg_roles grantee_role ON grantee_role.oid = acl.grantee
        WHERE n.nspname = $1
      ) privileges
      ORDER BY grantee, is_grantable, privilege_type
    `,
    [sourceSchema]
  );

  if (result.rows.length === 0) {
    logger.warn({ sourceSchema, targetSchema }, 'Skipped schema privilege copy: source schema not found');
    return;
  }

  const ownerRole = result.rows[0].owner_role;
  try {
    await postgresPool.query(`ALTER SCHEMA ${quoteIdentifier(targetSchema)} OWNER TO ${quoteIdentifier(ownerRole)}`);
  } catch (error) {
    logger.warn(
      { sourceSchema, targetSchema, ownerRole, error: error.message },
      'Skipped schema owner copy'
    );
  }

  await postgresPool.query(`REVOKE ALL ON SCHEMA ${quoteIdentifier(targetSchema)} FROM PUBLIC`);

  const grantsByRole = new Map();
  for (const row of result.rows) {
    const key = `${row.grantee}\0${row.is_grantable ? 'grantable' : 'plain'}`;
    const privileges = grantsByRole.get(key) ?? {
      grantee: row.grantee,
      isGrantable: row.is_grantable,
      privilegeTypes: []
    };

    privileges.privilegeTypes.push(row.privilege_type);
    grantsByRole.set(key, privileges);
  }

  for (const grant of grantsByRole.values()) {
    if (grant.privilegeTypes.length === 0) {
      continue;
    }

    await postgresPool.query(
      [
        `GRANT ${grant.privilegeTypes.join(', ')} ON SCHEMA ${quoteIdentifier(targetSchema)}`,
        `TO ${quoteRole(grant.grantee)}`,
        grant.isGrantable ? 'WITH GRANT OPTION' : ''
      ].filter(Boolean).join(' ')
    );
  }

  logger.info({ sourceSchema, targetSchema }, 'Schema privileges copied');
}

function createForeignTableSql({ sourceDatabase, serverName, targetSchema, tableName, columns }) {
  const columnDefinitions = columns
    .map((column) => `  ${quoteIdentifier(column.columnName)} ${mapMariaDbForeignColumnType(column)}`)
    .join(',\n');

  if (!columnDefinitions) {
    throw new Error(`No non-generated columns remain for ${tableName}`);
  }

  return [
    `CREATE FOREIGN TABLE ${quoteIdentifier(targetSchema)}.${quoteIdentifier(tableName)} (`,
    columnDefinitions,
    `) SERVER ${quoteIdentifier(serverName)}`,
    `OPTIONS (dbname ${quoteLiteral(sourceDatabase)}, table_name ${quoteLiteral(tableName)})`
  ].join('\n');
}

function mapMariaDbForeignColumnType(column) {
  if (column.dataType === 'bit') {
    return column.columnType && /^bit\(\d+\)$/i.test(column.columnType)
      ? column.columnType.toLowerCase()
      : 'bit varying';
  }

  if (['date', 'time', 'datetime', 'timestamp', 'year'].includes(column.dataType)) {
    return 'text';
  }

  return mapMariaDbColumnType(column);
}

async function listForeignSourceObjects(mariaDbPool, sourceDatabase) {
  const rows = await mariaDbPool.query(
    `
      SELECT TABLE_NAME AS tableName,
             TABLE_TYPE AS tableType
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = ?
        AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
      ORDER BY TABLE_NAME
    `,
    [sourceDatabase]
  );

  return rows;
}

async function ensurePostgresDatabase(config, database) {
  const maintenanceDatabase = config.maintenanceDatabase ?? 'postgres';
  const maintenancePool = new pg.Pool({
    ...config,
    database: maintenanceDatabase,
    max: 1
  });

  try {
    const exists = await maintenancePool.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [database]
    );

    if (exists.rowCount === 0) {
      await maintenancePool.query(`CREATE DATABASE ${quoteIdentifier(database)}`);
    }
  } finally {
    await maintenancePool.end();
  }
}

async function main() {
  const config = loadConfig();
  await ensurePostgresDatabase(config.postgres, TARGET_DATABASE);
  const logger = pino({ level: config.logLevel });

  const postgresPool = new pg.Pool({
    ...config.postgres,
    database: TARGET_DATABASE
  });
  const mariaDbPool = mariadb.createPool({
    ...config.mariadb,
    database: 'information_schema'
  });

  try {
    await postgresPool.query('CREATE EXTENSION IF NOT EXISTS mysql_fdw');
    await postgresPool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(TARGET_SCHEMA)} CASCADE`);
    await postgresPool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(TARGET_VIEW_SCHEMA)} CASCADE`);
    await postgresPool.query(`CREATE SCHEMA ${quoteIdentifier(TARGET_SCHEMA)}`);
    await postgresPool.query(`CREATE SCHEMA ${quoteIdentifier(TARGET_VIEW_SCHEMA)}`);
    await postgresPool.query(`DROP SERVER IF EXISTS ${quoteIdentifier(SERVER_NAME)} CASCADE`);
    await postgresPool.query(
      `
        CREATE SERVER ${quoteIdentifier(SERVER_NAME)}
        FOREIGN DATA WRAPPER mysql_fdw
        OPTIONS (host ${quoteLiteral(config.mariadb.host)}, port ${quoteLiteral(config.mariadb.port)})
      `
    );
    await postgresPool.query(
      `
        CREATE USER MAPPING FOR CURRENT_USER
        SERVER ${quoteIdentifier(SERVER_NAME)}
        OPTIONS (username ${quoteLiteral(config.mariadb.user)}, password ${quoteLiteral(config.mariadb.password)})
      `
    );

    const sourceObjects = await listForeignSourceObjects(mariaDbPool, SOURCE_DATABASE);
    let createdTableCount = 0;
    let createdViewCount = 0;
    const safeMappedTypes = new Set(['bit', 'date', 'time', 'datetime', 'timestamp', 'year']);

    for (const sourceObject of sourceObjects) {
      const tableName = sourceObject.tableName;
      const targetSchema = sourceObject.tableType === 'VIEW' ? TARGET_VIEW_SCHEMA : TARGET_SCHEMA;
      const columns = await listColumns(mariaDbPool, SOURCE_DATABASE, tableName);
      const sql = createForeignTableSql({
        sourceDatabase: SOURCE_DATABASE,
        serverName: SERVER_NAME,
        targetSchema,
        tableName,
        columns
      });
      await postgresPool.query(sql);

      if (sourceObject.tableType === 'VIEW') {
        createdViewCount += 1;
      } else {
        createdTableCount += 1;
      }

      const createdObjectCount = createdTableCount + createdViewCount;
      if (createdObjectCount % 25 === 0 || createdObjectCount === sourceObjects.length) {
        console.log(`[create-foreign-table] ${createdObjectCount}/${sourceObjects.length}`);
      }
    }

    const countResult = await postgresPool.query(
      `
        SELECT COUNT(*)::int AS count
        FROM information_schema.tables
        WHERE table_schema = $1
      `,
      [TARGET_SCHEMA]
    );

    const viewCountResult = await postgresPool.query(
      `
        SELECT COUNT(*)::int AS count
        FROM information_schema.tables
        WHERE table_schema = $1
      `,
      [TARGET_VIEW_SCHEMA]
    );

    const tableResult = await postgresPool.query(
      `
        SELECT table_name, table_type
        FROM information_schema.tables
        WHERE table_schema = $1
        ORDER BY table_name
      `,
      [TARGET_SCHEMA]
    );

    const viewResult = await postgresPool.query(
      `
        SELECT table_name, table_type
        FROM information_schema.tables
        WHERE table_schema = $1
        ORDER BY table_name
      `,
      [TARGET_VIEW_SCHEMA]
    );

    console.log(JSON.stringify({
      sourceDatabase: SOURCE_DATABASE,
      targetDatabase: TARGET_DATABASE,
      targetTableSchema: TARGET_SCHEMA,
      targetViewSchema: TARGET_VIEW_SCHEMA,
      serverName: SERVER_NAME,
      createdTableCount,
      createdViewCount,
      safeMappedTypes: [...safeMappedTypes],
      mountedTableCount: countResult.rows[0].count,
      mountedViewCount: viewCountResult.rows[0].count,
      tables: tableResult.rows,
      views: viewResult.rows
    }, null, 2));

    await copySchemaPrivileges({
      postgresPool,
      sourceSchema: 'public',
      targetSchema: TARGET_SCHEMA,
      logger
    });

    await copySchemaPrivileges({
      postgresPool,
      sourceSchema: 'public',
      targetSchema: TARGET_VIEW_SCHEMA,
      logger
    });

    await applyPostgresGrants({
      postgresPool,
      config: {
        ...config,
        postgres: {
          ...config.postgres,
          database: TARGET_DATABASE
        },
        migration: {
          ...config.migration,
          postgresSchema: TARGET_SCHEMA
        }
      },
      logger
    });

    await applyPostgresGrants({
      postgresPool,
      config: {
        ...config,
        postgres: {
          ...config.postgres,
          database: TARGET_DATABASE
        },
        migration: {
          ...config.migration,
          postgresSchema: TARGET_VIEW_SCHEMA
        }
      },
      logger
    });
  } finally {
    await Promise.all([
      postgresPool.end(),
      mariaDbPool.end()
    ]);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
