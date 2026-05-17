export function parseCommaSeparatedList(value) {
  return value
    ? value.split(',').map((item) => item.trim()).filter(Boolean)
    : [];
}

export async function ensurePostgresDatabaseIfNotDryRun(config, logger) {
  if (!config.migration.dryRun) {
    const { ensurePostgresDatabase } = await import('../db/postgres.js');
    await ensurePostgresDatabase(config.postgres, logger);
  }
}
