import pg from 'pg';
import { quoteIdentifier } from '../utils/sql.js';

const { Pool } = pg;

export function createPostgresPool(config) {
  const poolConfig = { ...config };
  delete poolConfig.maintenanceDatabase;
  return new Pool(poolConfig);
}

export async function checkPostgresConnection(pool) {
  const result = await pool.query('SELECT 1 AS ok');
  return result.rows[0]?.ok === 1;
}

export async function ensurePostgresDatabase(config, logger) {
  const { database, maintenanceDatabase = 'postgres', ...poolConfig } = config;

  if (database === maintenanceDatabase) {
    return;
  }

  const maintenancePool = new Pool({
    ...poolConfig,
    database: maintenanceDatabase,
    max: 1
  });

  try {
    const result = await maintenancePool.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [database]
    );

    if (result.rowCount > 0) {
      return;
    }

    await maintenancePool.query(`CREATE DATABASE ${quoteIdentifier(database)}`);
    logger.info({ database }, 'Created PostgreSQL database');
  } finally {
    await maintenancePool.end();
  }
}
