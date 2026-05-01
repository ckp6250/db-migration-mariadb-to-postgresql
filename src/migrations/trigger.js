import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { listTriggers } from '../schema/mariadb.js';
import { createTrigger, dropRoutine, dropTrigger, ensureSchema } from '../schema/postgres.js';
import { qualifiedName, quoteIdentifier } from '../utils/sql.js';
import { convertMariaDbSqlDefinition } from './view.js';
import { applyPostgresGrants } from '../db/postgres-privileges.js';

function logFileName(database) {
  const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  return path.join('logs', `trigger-migration-${database}-${timestamp}.jsonl`);
}

async function appendErrorLog(filePath, entry) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(entry)}\n`);
}

function triggerFunctionName(trigger) {
  return `${trigger.tableName}_${trigger.triggerName}_trigger_fn`.slice(0, 60);
}

function normalizeTriggerBody(trigger, sourceDatabase, targetSchema) {
  const converted = transformSetInserts(transformIsNull(convertMariaDbSqlDefinition(
    trigger.actionStatement ?? '',
    sourceDatabase,
    targetSchema
  )))
    .replaceAll(/\belseif\b/gi, 'ELSIF')
    .replaceAll(/\bisnull\s*\(([^()]+)\)/gi, '($1 IS NULL)')
    .replaceAll(/!\s*\(/g, 'NOT (')
    .replaceAll(/!\s*([\p{L}_][\p{L}\p{N}_."]*)/giu, 'NOT $1')
    .replaceAll(/^\s*set\s+@[A-Za-z_][A-Za-z0-9_]*\s*=.*;?/gim, '')
    .replaceAll(/;?\s*lc_time_names\s*:=\s*'[^']*'\s*;?/gi, ';')
    .replaceAll(/\bwhile\s+(.+?)\s+do\b/gi, 'WHILE $1 LOOP')
    .replaceAll(/\bend\s+while\b/gi, 'END LOOP')
    .replaceAll(/\bset\s+new\.("[^"]+"|[\p{L}_][\p{L}\p{N}_]*)\s*=/giu, 'NEW.$1 :=')
    .replaceAll(/\bset\s+old\.("[^"]+"|[\p{L}_][\p{L}\p{N}_]*)\s*=/giu, 'OLD.$1 :=')
    .replaceAll(/(^|;)\s*set\s+([\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s*=/gimu, '$1$2 :=')
    .replaceAll(/;?\s*lc_time_names\s*:=\s*'[^']*'\s*;?/gi, ';')
    .replaceAll(/\bnew\.([\p{L}_][\p{L}\p{N}_]*)/giu, (_match, columnName) => `NEW.${quoteIdentifier(columnName)}`)
    .replaceAll(/\bold\.([\p{L}_][\p{L}\p{N}_]*)/giu, (_match, columnName) => `OLD.${quoteIdentifier(columnName)}`)
    .replaceAll(/(\bupdate\s+[^\n;]+\n)([\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s*:=/giu, '$1set $2 =')
    .replaceAll(/\bthen\s+else\b/gi, 'THEN NULL; ELSE')
    .replaceAll(/\bthen\s+end\s+if\b/gi, 'THEN NULL; END IF')
    .replaceAll(/""/g, "''");

  const body = normalizeDeclarations(converted.trim());
  const returnStatement = trigger.eventManipulation === 'DELETE' ? 'RETURN OLD;' : 'RETURN NEW;';

  if (/^begin\b/i.test(body)) {
    return body.replace(/\bend\s*;?\s*$/i, `${returnStatement}\nEND`);
  }

  if (/^declare\b/i.test(body)) {
    return body.replace(/\bend\s*;?\s*$/i, `${returnStatement}\nEND`);
  }

  return `BEGIN\n  ${body.endsWith(';') ? body : `${body};`}\n  ${returnStatement}\nEND`;
}

function transformSetInserts(sql) {
  return sql.replaceAll(
    /\b(replace|insert)\s+into\s+([\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s+set\s+([^;]+);/giu,
    (_match, command, tableName, assignmentsText) => {
      const assignments = splitTopLevel(assignmentsText);
      const columns = [];
      const values = [];

      for (const assignment of assignments) {
        const separatorIndex = assignment.indexOf('=');

        if (separatorIndex === -1) {
          return _match;
        }

        columns.push(assignment.slice(0, separatorIndex).trim());
        values.push(assignment.slice(separatorIndex + 1).trim());
      }

      const conflictClause = command.toLowerCase() === 'replace' ? ' ON CONFLICT DO NOTHING' : '';
      return `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES (${values.join(', ')})${conflictClause};`;
    }
  );
}

function splitTopLevel(input, delimiter = ',') {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    const next = input[index + 1];

    if (quote) {
      if (character === quote && next === quote) {
        index += 1;
      } else if (character === quote) {
        quote = null;
      }

      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
    } else if (character === delimiter && depth === 0) {
      parts.push(input.slice(start, index).trim());
      start = index + 1;
    }
  }

  parts.push(input.slice(start).trim());
  return parts;
}

function transformIsNull(sql) {
  return transformFunctionCalls(sql, 'isnull', (argsText) => `(${argsText} IS NULL)`);
}

function transformFunctionCalls(sql, functionName, transformer) {
  let output = '';
  let cursor = 0;
  const functionPattern = new RegExp(`\\b${functionName}\\s*\\(`, 'gi');

  while (true) {
    functionPattern.lastIndex = cursor;
    const match = functionPattern.exec(sql);

    if (!match) {
      output += sql.slice(cursor);
      break;
    }

    const openParenIndex = functionPattern.lastIndex - 1;
    const closeParenIndex = findMatchingParen(sql, openParenIndex);

    if (closeParenIndex === -1) {
      output += sql.slice(cursor);
      break;
    }

    output += sql.slice(cursor, match.index);
    output += transformer(sql.slice(openParenIndex + 1, closeParenIndex));
    cursor = closeParenIndex + 1;
  }

  return output;
}

function findMatchingParen(sql, openParenIndex) {
  let depth = 0;
  let quote = null;

  for (let index = openParenIndex; index < sql.length; index += 1) {
    const character = sql[index];
    const next = sql[index + 1];

    if (quote) {
      if (character === quote && next === quote) {
        index += 1;
      } else if (character === quote) {
        quote = null;
      }

      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;

      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
}

function normalizeDeclarations(body) {
  const beginMatch = /^begin\b/i.exec(body);

  if (!beginMatch) {
    return body;
  }

  let rest = body.slice(beginMatch[0].length).trimStart();
  const declarations = [];

  while (/^declare\b/i.test(rest)) {
    const statementEnd = rest.indexOf(';');

    if (statementEnd === -1) {
      break;
    }

    declarations.push(convertDeclareStatement(rest.slice(0, statementEnd + 1)));
    rest = rest.slice(statementEnd + 1).trimStart();
  }

  if (declarations.length === 0) {
    return body;
  }

  return `DECLARE\n  ${declarations.join('\n  ')}\nBEGIN\n  ${rest}`;
}

function convertDeclareStatement(statement) {
  const match = /^declare\s+(.+?)\s+([A-Za-z]+)(\s*\([^)]*\))?(\s+default\s+(.+?))?\s*;?$/is.exec(statement.trim());

  if (!match) {
    return statement;
  }

  const [, namesText, dataType, detail = '', , defaultValue] = match;
  const type = `${dataType.toLowerCase()}${detail}`;
  const defaultExpression = defaultValue ? ` DEFAULT ${defaultValue.trim()}` : '';

  return namesText
    .split(',')
    .map((name) => `${formatVariableName(name.trim())} ${type}${defaultExpression};`)
    .join('\n  ');
}

function formatVariableName(name) {
  const value = String(name);

  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    return value.toLowerCase();
  }

  return quoteIdentifier(value);
}

export function convertMariaDbTriggerDefinition(trigger, sourceDatabase, targetSchema) {
  const functionName = triggerFunctionName(trigger);
  const functionDefinition = `CREATE OR REPLACE FUNCTION ${qualifiedName(targetSchema, functionName)}()
RETURNS trigger
LANGUAGE plpgsql
AS $$
${normalizeTriggerBody(trigger, sourceDatabase, targetSchema)}
$$`;

  const triggerDefinition = `CREATE TRIGGER ${quoteIdentifier(trigger.triggerName)}
${trigger.actionTiming} ${trigger.eventManipulation}
ON ${qualifiedName(targetSchema, trigger.tableName)}
FOR EACH ROW
EXECUTE FUNCTION ${qualifiedName(targetSchema, functionName)}()`;

  return {
    functionName,
    functionDefinition,
    triggerDefinition
  };
}

function buildTriggerStubDefinition(trigger, targetSchema) {
  const functionName = triggerFunctionName(trigger);
  const returnStatement = trigger.eventManipulation === 'DELETE' ? 'RETURN OLD;' : 'RETURN NEW;';
  const functionDefinition = `CREATE OR REPLACE FUNCTION ${qualifiedName(targetSchema, functionName)}()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  ${returnStatement}
END
$$`;

  const triggerDefinition = `CREATE TRIGGER ${quoteIdentifier(trigger.triggerName)}
${trigger.actionTiming} ${trigger.eventManipulation}
ON ${qualifiedName(targetSchema, trigger.tableName)}
FOR EACH ROW
EXECUTE FUNCTION ${qualifiedName(targetSchema, functionName)}()`;

  return {
    functionName,
    functionDefinition,
    triggerDefinition
  };
}

export async function migrateTriggers({ mariaDbPool, postgresPool, config, logger }) {
  const database = config.mariadb.database;
  const schema = config.migration.postgresSchema;
  const errorLogFile = logFileName(database);

  logger.info(
    {
      schema,
      selectedTriggers: config.migration.tables,
      dryRun: config.migration.dryRun,
      errorLogFile
    },
    'Starting trigger migration'
  );

  try {
    const triggers = await listTriggers(mariaDbPool, database, config.migration.tables);

    if (triggers.length === 0) {
      logger.warn('No triggers matched migration settings');
      return;
    }

    if (config.migration.createSchema && !config.migration.dryRun) {
      await ensureSchema(postgresPool, schema);
    }

    let created = 0;
    let stubbed = 0;
    let skipped = 0;

    for (const trigger of triggers) {
      const definitions = convertMariaDbTriggerDefinition(trigger, database, schema);
      const triggerLogger = logger.child({
        triggerName: trigger.triggerName,
        tableName: trigger.tableName
      });

      if (config.migration.dryRun) {
        triggerLogger.info(definitions, 'Dry run: trigger inspected');
        continue;
      }

      try {
        await dropTrigger(postgresPool, schema, trigger.tableName, trigger.triggerName);
        await dropRoutine(postgresPool, schema, definitions.functionName);
        await createTrigger(postgresPool, definitions.functionDefinition, definitions.triggerDefinition);

        created += 1;
        triggerLogger.info('Trigger migration completed');
      } catch (error) {
        const stubDefinitions = buildTriggerStubDefinition(trigger, schema);
        const logEntry = {
          timestamp: new Date().toISOString(),
          database,
          schema,
          triggerName: trigger.triggerName,
          tableName: trigger.tableName,
          actionTiming: trigger.actionTiming,
          eventManipulation: trigger.eventManipulation,
          error: error.message,
          functionDefinition: definitions.functionDefinition,
          triggerDefinition: definitions.triggerDefinition,
          stubFunctionDefinition: stubDefinitions.functionDefinition,
          stubTriggerDefinition: stubDefinitions.triggerDefinition
        };

        try {
          await dropTrigger(postgresPool, schema, trigger.tableName, trigger.triggerName);
          await dropRoutine(postgresPool, schema, stubDefinitions.functionName);
          await createTrigger(
            postgresPool,
            stubDefinitions.functionDefinition,
            stubDefinitions.triggerDefinition
          );

          stubbed += 1;
          await appendErrorLog(errorLogFile, { ...logEntry, stubCreated: true });
          triggerLogger.warn(
            { error: error.message, errorLogFile },
            'Trigger migration failed; stub created'
          );
        } catch (stubError) {
          skipped += 1;
          await appendErrorLog(errorLogFile, {
            ...logEntry,
            stubCreated: false,
            stubError: stubError.message
          });
          triggerLogger.warn(
            { error: error.message, stubError: stubError.message, errorLogFile },
            'Trigger migration skipped'
          );
        }
      }
    }

    logger.info(
      { triggers: triggers.length, created, stubbed, skipped, errorLogFile },
      'Trigger migration completed'
    );

    await applyPostgresGrants({ postgresPool, config, logger });
  } finally {
    await mariaDbPool.end();
    await postgresPool.end();
  }
}
