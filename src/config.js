import 'dotenv/config';

const requiredEnv = [
  'MARIADB_HOST',
  'MARIADB_PORT',
  'MARIADB_USER',
  'MARIADB_PASSWORD',
  'MARIADB_DATABASE',
  'POSTGRES_HOST',
  'POSTGRES_PORT',
  'POSTGRES_USER',
  'POSTGRES_PASSWORD',
  'POSTGRES_DATABASE'
];

function readBoolean(name, fallback) {
  const rawValue = process.env[name] ?? fallback;
  const normalized = String(rawValue).trim().toLowerCase();

  if (['true', '1', 'yes', 'y'].includes(normalized)) {
    return true;
  }

  if (['false', '0', 'no', 'n'].includes(normalized)) {
    return false;
  }

  throw new Error(`${name} must be a boolean`);
}

function readInteger(name, fallback) {
  const rawValue = process.env[name] === undefined || process.env[name] === null || String(process.env[name]).trim() === ''
    ? fallback
    : process.env[name];
  const value = Number.parseInt(rawValue, 10);

  if (Number.isNaN(value)) {
    throw new Error(`${name} must be an integer`);
  }

  return value;
}

function readList(name) {
  return (process.env[name] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function readOptionalInteger(name) {
  const rawValue = process.env[name];

  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return null;
  }

  return readInteger(name);
}

export function loadConfig() {
  const missing = requiredEnv.filter((name) => !process.env[name]);

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  return {
    logLevel: process.env.LOG_LEVEL ?? 'info',
    batchSize: readInteger('BATCH_SIZE', '1000'),
    migration: {
      tables: readList('MIGRATION_TABLES'),
      startAtTable: (process.env.MIGRATION_START_AT_TABLE ?? '').trim(),
      startAfterTable: (process.env.MIGRATION_START_AFTER_TABLE ?? '').trim(),
      postgresSchema: process.env.POSTGRES_SCHEMA || 'public',
      createSchema: readBoolean('CREATE_SCHEMA', 'true'),
      truncateBeforeLoad: readBoolean('TRUNCATE_BEFORE_LOAD', 'false'),
      dataOnly: readBoolean('DATA_ONLY', 'false'),
      createForeignKeys: readBoolean('CREATE_FOREIGN_KEYS', 'false'),
      dryRun: readBoolean('DRY_RUN', 'false'),
      useCopy: readBoolean('POSTGRES_USE_COPY', 'false'),
      countTotalRows: readBoolean('COUNT_TOTAL_ROWS', 'true'),
      batchDelayMs: readOptionalInteger('BATCH_DELAY_MS') ?? 0
    },
    mariadb: {
      host: process.env.MARIADB_HOST,
      port: readInteger('MARIADB_PORT'),
      user: process.env.MARIADB_USER,
      password: process.env.MARIADB_PASSWORD,
      database: process.env.MARIADB_DATABASE,
      connectionLimit: 5
    },
    mariadbPrimary: {
      host: (process.env.MARIADB_PRIMARY_HOST ?? '').trim(),
      port: readInteger('MARIADB_PRIMARY_PORT', process.env.MARIADB_PORT),
      user: process.env.MARIADB_PRIMARY_USER || process.env.MARIADB_USER,
      password: process.env.MARIADB_PRIMARY_PASSWORD || process.env.MARIADB_PASSWORD,
      database: process.env.MARIADB_PRIMARY_DATABASE || process.env.MARIADB_DATABASE,
      connectionLimit: 2
    },
    postgres: {
      host: process.env.POSTGRES_HOST,
      port: readInteger('POSTGRES_PORT'),
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
      database: process.env.POSTGRES_DATABASE,
      maintenanceDatabase: process.env.POSTGRES_MAINTENANCE_DATABASE || 'postgres',
      grantUsers: readList('POSTGRES_GRANT_USERS'),
      ownerRole: (process.env.POSTGRES_OWNER_ROLE ?? '').trim(),
      max: 5
    }
  };
}
