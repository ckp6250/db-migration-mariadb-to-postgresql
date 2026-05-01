import { quoteIdentifier } from '../utils/sql.js';

async function roleExists(client, roleName) {
  const result = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
  return result.rowCount > 0;
}

function normalizeRoleList(input) {
  return (input ?? [])
    .map((value) => String(value).trim())
    .filter(Boolean);
}

async function applyOwnership({ postgresPool, database, schema, role, logger }) {
  const schemaIdent = quoteIdentifier(schema);
  const roleIdent = quoteIdentifier(role);

  // Database owner controls many "admin" style actions and can always grant itself privileges.
  await postgresPool.query(`ALTER DATABASE ${quoteIdentifier(database)} OWNER TO ${roleIdent}`);
  await postgresPool.query(`ALTER SCHEMA ${schemaIdent} OWNER TO ${roleIdent}`);

  const relations = await postgresPool.query(
    `
      SELECT c.relkind, c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
        AND c.relkind IN ('r','p','v','m','S','f')
      ORDER BY c.relkind, c.relname
    `,
    [schema]
  );

  // Sequences owned by a table column (SERIAL/IDENTITY) cannot be reassigned directly with
  // ALTER SEQUENCE ... OWNER. They follow the table owner; attempting to change them errors with:
  // "Sequence ... is linked to table ...".
  const ownedSequencesResult = await postgresPool.query(
    `
      SELECT c.relname AS sequence_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_depend d ON d.objid = c.oid
      JOIN pg_class t ON t.oid = d.refobjid
      WHERE n.nspname = $1
        AND c.relkind = 'S'
        AND d.classid = 'pg_class'::regclass
        AND d.refclassid = 'pg_class'::regclass
        AND d.refobjsubid <> 0
        AND d.deptype IN ('a','i')
        AND t.relkind IN ('r','p')
    `,
    [schema]
  );
  const ownedSequences = new Set(ownedSequencesResult.rows.map((row) => row.sequence_name));

  for (const row of relations.rows) {
    const nameIdent = quoteIdentifier(row.relname);

    // relkind:
    // r = table, p = partitioned table, f = foreign table
    // v = view, m = materialized view, S = sequence
    if (['r', 'p', 'f'].includes(row.relkind)) {
      try {
        // Tables first so dependent objects (like identity sequences) follow.
        await postgresPool.query(`ALTER TABLE ${schemaIdent}.${nameIdent} OWNER TO ${roleIdent}`);
      } catch (error) {
        logger.warn(
          { schema, object: row.relname, kind: row.relkind, error: error.message },
          'Skipped ownership update for relation'
        );
      }
    } else if (row.relkind === 'v') {
      try {
        await postgresPool.query(`ALTER VIEW ${schemaIdent}.${nameIdent} OWNER TO ${roleIdent}`);
      } catch (error) {
        logger.warn(
          { schema, object: row.relname, kind: row.relkind, error: error.message },
          'Skipped ownership update for relation'
        );
      }
    } else if (row.relkind === 'm') {
      try {
        await postgresPool.query(`ALTER MATERIALIZED VIEW ${schemaIdent}.${nameIdent} OWNER TO ${roleIdent}`);
      } catch (error) {
        logger.warn(
          { schema, object: row.relname, kind: row.relkind, error: error.message },
          'Skipped ownership update for relation'
        );
      }
    } else if (row.relkind === 'S') {
      if (ownedSequences.has(row.relname)) {
        continue;
      }

      try {
        await postgresPool.query(`ALTER SEQUENCE ${schemaIdent}.${nameIdent} OWNER TO ${roleIdent}`);
      } catch (error) {
        logger.warn(
          { schema, object: row.relname, kind: row.relkind, error: error.message },
          'Skipped ownership update for sequence'
        );
      }
    }
  }

  const routines = await postgresPool.query(
    `
      SELECT p.prokind,
             p.proname,
             pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1
      ORDER BY p.proname, args
    `,
    [schema]
  );

  for (const row of routines.rows) {
    const routineIdent = `${schemaIdent}.${quoteIdentifier(row.proname)}(${row.args ?? ''})`;

    if (row.prokind === 'p') {
      try {
        await postgresPool.query(`ALTER PROCEDURE ${routineIdent} OWNER TO ${roleIdent}`);
      } catch (error) {
        logger.warn(
          { schema, object: row.proname, kind: 'procedure', args: row.args, error: error.message },
          'Skipped ownership update for routine'
        );
      }
    } else {
      // f = function, a = aggregate, w = window
      try {
        await postgresPool.query(`ALTER FUNCTION ${routineIdent} OWNER TO ${roleIdent}`);
      } catch (error) {
        logger.warn(
          { schema, object: row.proname, kind: 'function', args: row.args, error: error.message },
          'Skipped ownership update for routine'
        );
      }
    }
  }

  logger.info({ database, schema, ownerRole: role }, 'PostgreSQL ownership updated');
}

export async function applyPostgresGrants({ postgresPool, config, logger }) {
  const roles = normalizeRoleList(config?.postgres?.grantUsers);
  const isDryRun = Boolean(config?.migration?.dryRun);
  const database = config.postgres.database;
  const schema = config.migration.postgresSchema;
  const ownerRole = String(config?.postgres?.ownerRole ?? '').trim();

  if (isDryRun) {
    return;
  }

  const existingRoles = [];

  if (ownerRole) {
    const exists = await roleExists(postgresPool, ownerRole);

    if (!exists) {
      logger.warn({ role: ownerRole }, 'Skipped ownership update: PostgreSQL role does not exist');
    } else {
      await applyOwnership({ postgresPool, database, schema, role: ownerRole, logger });
    }
  }

  if (roles.length === 0) {
    return;
  }

  for (const role of roles) {
    // If the role does not exist, we skip so the migration doesn't fail late.
    // Creating roles is intentionally out of scope for this migrator.
    // (This behavior matches the "best-effort" approach used elsewhere.)
    // Note: requires access to pg_roles; any connected user can read it.
    const exists = await roleExists(postgresPool, role);

    if (!exists) {
      logger.warn({ role }, 'Skipped grants: PostgreSQL role does not exist');
      continue;
    }

    existingRoles.push(role);
  }

  if (existingRoles.length === 0) {
    return;
  }

  for (const role of existingRoles) {
    const roleIdent = quoteIdentifier(role);
    const databaseIdent = quoteIdentifier(database);
    const schemaIdent = quoteIdentifier(schema);

    await postgresPool.query(`GRANT ALL PRIVILEGES ON DATABASE ${databaseIdent} TO ${roleIdent}`);
    await postgresPool.query(`GRANT ALL PRIVILEGES ON SCHEMA ${schemaIdent} TO ${roleIdent}`);
    await postgresPool.query(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${schemaIdent} TO ${roleIdent}`);
    await postgresPool.query(`GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${schemaIdent} TO ${roleIdent}`);
    await postgresPool.query(`GRANT ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA ${schemaIdent} TO ${roleIdent}`);
    await postgresPool.query(`GRANT ALL PRIVILEGES ON ALL PROCEDURES IN SCHEMA ${schemaIdent} TO ${roleIdent}`);

    // Future-proof: make sure objects created by the migration user also grant to the app role.
    // Default privileges are per (creating) role; this runs as the current session user.
    await postgresPool.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schemaIdent} GRANT ALL PRIVILEGES ON TABLES TO ${roleIdent}`);
    await postgresPool.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schemaIdent} GRANT ALL PRIVILEGES ON SEQUENCES TO ${roleIdent}`);
    await postgresPool.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schemaIdent} GRANT ALL PRIVILEGES ON FUNCTIONS TO ${roleIdent}`);
  }

  logger.info(
    { database, schema, roles: existingRoles },
    'PostgreSQL privileges granted'
  );
}
