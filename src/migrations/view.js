import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { listColumns, listViews } from '../schema/mariadb.js';
import { createView, dropView, ensureSchema } from '../schema/postgres.js';
import { quoteIdentifier } from '../utils/sql.js';
import { mapMariaDbColumnType } from '../schema/type-mapping.js';
import { applyPostgresGrants } from '../db/postgres-privileges.js';

function logFileName(database) {
  const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  return path.join('logs', `view-migration-${database}-${timestamp}.jsonl`);
}

async function appendErrorLog(filePath, entry) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(entry)}\n`);
}

function replaceBacktickIdentifiers(sql) {
  return sql.replaceAll(/`([^`]+)`/g, (_, identifier) => quoteIdentifier(identifier));
}

function qualifySourceDatabaseReferences(sql, sourceDatabase, targetSchema) {
  const source = quoteIdentifier(sourceDatabase);
  const target = quoteIdentifier(targetSchema);

  return sql.replaceAll(`${source}.`, `${target}.`);
}

function transformDateFormat(argsText) {
  const args = splitTopLevel(argsText);

  if (args.length !== 2) {
    return `date_format(${argsText})`;
  }

  const format = args[1].replace(/^'(.*)'$/s, '$1');
  const postgresFormat = format
    .replaceAll('%Y', 'YYYY')
    .replaceAll('%y', 'YY')
    .replaceAll('%m', 'MM')
    .replaceAll('%c', 'FMMM')
    .replaceAll('%d', 'DD')
    .replaceAll('%e', 'FMDD')
    .replaceAll('%H', 'HH24')
    .replaceAll('%i', 'MI')
    .replaceAll('%s', 'SS');

  return `to_char(${args[0]}, '${postgresFormat.replaceAll("'", "''")}')`;
}

function transformDateAdd(argsText) {
  const args = splitTopLevel(argsText);

  if (args.length !== 2) {
    return `date_add(${argsText})`;
  }

  const intervalMatch = /^interval\s+(.+)\s+(day|month|year)$/is.exec(args[1].trim());

  if (!intervalMatch) {
    return `date_add(${argsText})`;
  }

  return `(${args[0]} + (${intervalMatch[1].trim()}) * INTERVAL '1 ${intervalMatch[2].toLowerCase()}')`;
}

function transformInstr(argsText) {
  const args = splitTopLevel(argsText);

  if (args.length !== 2) {
    return `instr(${argsText})`;
  }

  return `strpos(${args[0]}, ${args[1]})`;
}

function transformLocate(argsText) {
  const args = splitTopLevel(argsText);

  if (args.length < 2) {
    return `locate(${argsText})`;
  }

  return `strpos(${args[1]}, ${args[0]})`;
}

function normalizeFunctions(sql) {
  const normalizedSql = sql
    .replaceAll(/\bifnull\s*\(/gi, 'COALESCE(')
    .replaceAll(/\bcurdate\s*\(\s*\)/gi, 'CURRENT_DATE')
    .replaceAll(/\bcurrent_date\s*\(\s*\)/gi, 'CURRENT_DATE')
    .replaceAll(/\bnow\s*\(\s*\)/gi, 'CURRENT_TIMESTAMP')
    .replaceAll(/\bcurrent_timestamp\s*\(\s*\)/gi, 'CURRENT_TIMESTAMP')
    .replaceAll(/\bconcat\s*\(/gi, 'CONCAT(')
    .replaceAll(/\byear\s*\(([^)]+)\)/gi, "to_char($1, 'YYYY')")
    .replaceAll(/\bday\s*\(([^)]+)\)/gi, 'EXTRACT(DAY FROM $1)')
    .replaceAll(/\bnot\s*\(/gi, 'NOT (')
    .replaceAll(/!\s*\(/g, 'NOT (')
    .replaceAll(/\)\s*select\b/gi, ') SELECT')
    .replaceAll(/\s+regexp\s+/gi, ' ~ ')
    .replaceAll(/\border\s+by\s+''(?:\s*,\s*'')*\s*$/gi, '');

  return normalizeLooseComparisons(normalizeZeroDateComparisons(transformRepeatedly(
    transformFunctionCalls(transformFunctionCalls(transformFunctionCalls(transformFunctionCalls(transformFunctionCalls(transformFunctionCalls(
      normalizedSql,
      'date_format',
      transformDateFormat
    ), 'date_add', transformDateAdd), 'instr', transformInstr), 'locate', transformLocate), 'find_in_set', transformFindInSet), 'group_concat', transformGroupConcat),
    (value) => transformFunctionCalls(value, 'if', transformIf)
  )));
}

function transformRepeatedly(sql, transformer) {
  let current = sql;

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const next = transformer(current);

    if (next === current) {
      return current;
    }

    current = next;
  }

  return current;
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

function normalizeZeroDateComparisons(sql) {
  return sql
    .replaceAll(/((?:"[^"]+"\.)*"[^"]+")\s*(?:<>|!=)\s*'0000-00-00'/g, '$1 IS NOT NULL')
    .replaceAll(/((?:"[^"]+"\.)*"[^"]+")\s*=\s*'0000-00-00'/g, '$1 IS NULL');
}

function normalizeLooseComparisons(sql) {
  return sql
    .replaceAll(/((?:"[^"]+"\.)*"is[^"]+")\s*=\s*0\b/gi, '$1 = false')
    .replaceAll(/((?:"[^"]+"\.)*"is[^"]+")\s*=\s*1\b/gi, '$1 = true')
    .replaceAll(/((?:"[^"]+"\.)*"is[^"]+")\s*<>\s*0\b/gi, '$1 <> false')
    .replaceAll(/((?:"[^"]+"\.)*"is[^"]+")\s*<>\s*1\b/gi, '$1 <> true')
    .replaceAll(/COALESCE\(((?:"[^"]+"\.)*"[^"]+"),\s*0\)/g, "COALESCE($1,'')")
    .replaceAll(/COALESCE\(((?:"[^"]+"\.)*"[^"]*date"),\s*''\)/gi, "COALESCE($1::text,'')")
    .replaceAll(/("public"\."stkinvomain"\."flag")\s*=\s*(\d+)\b/g, "$1 = '$2'")
    .replaceAll(/((?:"[^"]+"\.)*"classid")\s*<>\s*(\d+)\b/gi, "$1 <> '$2'")
    .replaceAll(/((?:"[^"]+"\.)*"classid")\s*=\s*(\d+)\b/gi, "$1 = '$2'")
    .replaceAll(/(to_char\([^)]+,\s*'YYYY'\))\s*([<>=!]+)\s*(\d{4})\b/g, "$1 $2 '$3'")
    .replaceAll(/"func_取得連絡人姓名"\(([^()]+)\)/g, '"func_取得連絡人姓名"($1::integer)')
    .replaceAll(/"func_取得保留明細"\(([^,]+),\s*CURRENT_DATE\)/g, '"func_取得保留明細"($1, 0)');
}

function normalizeGroupedSelects(sql) {
  return splitTopLevelUnions(sql)
    .map((part) => normalizeGroupedSelect(part))
    .join('');
}

function splitTopLevelUnions(sql) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;

  for (let index = 0; index < sql.length; index += 1) {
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
    } else if (depth === 0 && /^union(?:\s+all)?\b/i.test(sql.slice(index))) {
      const match = /^union(?:\s+all)?\b/i.exec(sql.slice(index))[0];
      parts.push(sql.slice(start, index));
      parts.push(sql.slice(index, index + match.length));
      index += match.length - 1;
      start = index + 1;
    }
  }

  parts.push(sql.slice(start));
  return parts;
}

function normalizeGroupedSelect(sql) {
  const selectIndex = findTopLevelKeyword(sql, 'select');
  const fromIndex = findTopLevelKeyword(sql, 'from', selectIndex + 6);
  const groupByIndex = findTopLevelKeyword(sql, 'group by', fromIndex + 4);

  if (selectIndex === -1 || fromIndex === -1 || groupByIndex === -1) {
    return sql;
  }

  const groupEndIndex = findFirstTopLevelKeyword(sql, ['having', 'order by', 'limit'], groupByIndex + 8);
  const orderByIndex = findTopLevelKeyword(sql, 'order by', groupByIndex + 8);
  const orderEndIndex = orderByIndex === -1
    ? -1
    : findFirstTopLevelKeyword(sql, ['limit'], orderByIndex + 8);
  const selectText = sql.slice(selectIndex + 6, fromIndex);
  const groupText = sql.slice(groupByIndex + 8, groupEndIndex === -1 ? sql.length : groupEndIndex);
  const orderText = orderByIndex === -1
    ? ''
    : sql.slice(orderByIndex + 8, orderEndIndex === -1 ? sql.length : orderEndIndex);
  const groupExpressions = splitTopLevel(groupText).map(normalizeExpression);
  const candidateExpressions = [
    ...splitTopLevel(selectText).map(stripSelectAlias),
    ...splitTopLevel(orderText).map(stripOrderingDirection)
  ];
  const missingExpressions = candidateExpressions
    .filter((expression) => shouldGroupExpression(expression))
    .filter((expression) => !groupExpressions.includes(normalizeExpression(expression)));

  if (missingExpressions.length === 0) {
    return sql;
  }

  const prefix = sql.slice(0, groupByIndex + 8);
  const suffix = groupEndIndex === -1 ? '' : sql.slice(groupEndIndex);
  const separator = groupText.trim().length > 0 ? ', ' : '';

  return `${prefix}${groupText}${separator}${missingExpressions.join(', ')} ${suffix}`.trimEnd();
}

function findFirstTopLevelKeyword(sql, keywords, startIndex = 0) {
  const matches = keywords
    .map((keyword) => findTopLevelKeyword(sql, keyword, startIndex))
    .filter((index) => index !== -1);

  return matches.length === 0 ? -1 : Math.min(...matches);
}

function findTopLevelKeyword(sql, keyword, startIndex = 0) {
  let depth = 0;
  let quote = null;
  const pattern = new RegExp(`\\b${keyword.replaceAll(' ', '\\s+')}\\b`, 'iy');

  for (let index = startIndex; index < sql.length; index += 1) {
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
    } else if (depth === 0) {
      pattern.lastIndex = index;

      if (pattern.test(sql)) {
        return index;
      }
    }
  }

  return -1;
}

function stripSelectAlias(expression) {
  const asIndex = findTopLevelAlias(expression);

  return (asIndex === -1 ? expression : expression.slice(0, asIndex)).trim();
}

function stripOrderingDirection(expression) {
  return expression
    .replaceAll(/\s+(?:asc|desc)\s*(?:nulls\s+(?:first|last))?\s*$/gi, '')
    .trim();
}

function findTopLevelAlias(expression) {
  let depth = 0;
  let quote = null;

  for (let index = 0; index < expression.length; index += 1) {
    const character = expression[index];
    const next = expression[index + 1];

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
    } else if (depth === 0 && /\s+as\s+/i.test(expression.slice(index, index + 6))) {
      return index;
    }
  }

  return -1;
}

function shouldGroupExpression(expression) {
  const trimmed = expression.trim();

  return trimmed !== ''
    && !/^(?:null|true|false|\d+(?:\.\d+)?|'[^']*')$/i.test(trimmed)
    && !/\bover\s*\(/i.test(trimmed)
    && !/\b(?:count|sum|min|max|avg|string_agg|array_agg|json_agg)\s*\(/i.test(trimmed);
}

function normalizeExpression(expression) {
  return expression.replaceAll(/\s+/g, ' ').trim().toLowerCase();
}

function transformIf(argsText) {
  const args = splitTopLevel(argsText);

  if (args.length !== 3) {
    return `if(${argsText})`;
  }

  return `(CASE WHEN ${args[0]} THEN ${args[1]} ELSE ${args[2]} END)`;
}

function transformFindInSet(argsText) {
  const args = splitTopLevel(argsText);

  if (args.length !== 2) {
    return `find_in_set(${argsText})`;
  }

  return `(${args[0]}::text = ANY(string_to_array(${args[1]}, ',')))`;
}

function transformGroupConcat(argsText) {
  const separatorMatch = /\s+separator\s+(.+)$/i.exec(argsText);
  const separator = separatorMatch?.[1]?.trim() ?? "','";
  const expressionText = separatorMatch ? argsText.slice(0, separatorMatch.index).trim() : argsText.trim();
  const orderMatch = /\s+order\s+by\s+(.+)$/i.exec(expressionText);
  const expression = orderMatch ? expressionText.slice(0, orderMatch.index).trim() : expressionText;
  const orderBy = orderMatch && !/^distinct\b/i.test(expression) ? ` ORDER BY ${orderMatch[1].trim()}` : '';

  return `string_agg(${expression}::text, ${separator}${orderBy})`;
}

export function convertMariaDbSqlDefinition(sqlDefinition, sourceDatabase, targetSchema) {
  return normalizeFunctions(
    qualifySourceDatabaseReferences(
      replaceBacktickIdentifiers(sqlDefinition),
      sourceDatabase,
      targetSchema
    )
  );
}

export function convertMariaDbViewDefinition(viewDefinition, sourceDatabase, targetSchema) {
  return normalizeGroupedSelects(convertMariaDbSqlDefinition(viewDefinition, sourceDatabase, targetSchema));
}

async function createMigratedView(postgresPool, schema, viewName, viewDefinition) {
  try {
    await createView(postgresPool, schema, viewName, viewDefinition);
  } catch (error) {
    if (!/cannot change (name|data type) of view column/i.test(error.message)) {
      throw error;
    }

    await dropView(postgresPool, schema, viewName);
    await createView(postgresPool, schema, viewName, viewDefinition);
  }
}

function buildViewStubDefinition(columns) {
  const selectList = columns.map((column) => (
    `NULL::${mapMariaDbColumnType(column)} AS ${quoteIdentifier(column.columnName)}`
  ));

  return `SELECT ${selectList.length > 0 ? selectList.join(', ') : 'NULL::integer AS "__stub"'} WHERE false`;
}

export async function migrateViews({ mariaDbPool, postgresPool, config, logger }) {
  const database = config.mariadb.database;
  const schema = config.migration.postgresSchema;
  const errorLogFile = logFileName(database);

  logger.info(
    {
      schema,
      selectedViews: config.migration.tables,
      dryRun: config.migration.dryRun,
      errorLogFile
    },
    'Starting view migration'
  );

  try {
    const views = await listViews(mariaDbPool, database, config.migration.tables);

    if (views.length === 0) {
      logger.warn('No views matched migration settings');
      return;
    }

    if (config.migration.createSchema && !config.migration.dryRun) {
      await ensureSchema(postgresPool, schema);
    }

    let created = 0;
    let stubbed = 0;
    let skipped = 0;
    let pending = await Promise.all(views.map(async (view) => ({
      ...view,
      columns: await listColumns(mariaDbPool, database, view.viewName),
      viewDefinition: convertMariaDbViewDefinition(view.viewDefinition, database, schema)
    })));

    for (let pass = 1; pass <= 3 && pending.length > 0; pass += 1) {
      const failed = [];

      for (const view of pending) {
        const viewLogger = logger.child({ viewName: view.viewName, pass });

        if (config.migration.dryRun) {
          viewLogger.info({ viewDefinition: view.viewDefinition }, 'Dry run: view inspected');
          continue;
        }

        try {
          await createMigratedView(postgresPool, schema, view.viewName, view.viewDefinition);
          created += 1;
          viewLogger.info('View migration completed');
        } catch (error) {
          failed.push({ ...view, error });

          if (pass === 3) {
            const stubDefinition = buildViewStubDefinition(view.columns);
            const logEntry = {
              timestamp: new Date().toISOString(),
              database,
              schema,
              viewName: view.viewName,
              error: error.message,
              viewDefinition: view.viewDefinition,
              stubDefinition
            };

            try {
              await createMigratedView(postgresPool, schema, view.viewName, stubDefinition);
              stubbed += 1;
              await appendErrorLog(errorLogFile, { ...logEntry, stubCreated: true });
              viewLogger.warn(
                { error: error.message, errorLogFile },
                'View migration failed; stub created'
              );
            } catch (stubError) {
              skipped += 1;
              await appendErrorLog(errorLogFile, {
                ...logEntry,
                stubCreated: false,
                stubError: stubError.message
              });
              viewLogger.warn(
                { error: error.message, stubError: stubError.message, errorLogFile },
                'View migration skipped'
              );
            }
          } else {
            viewLogger.debug({ error: error.message }, 'View migration deferred');
          }
        }
      }

      pending = failed;
    }

    logger.info(
      { views: views.length, created, stubbed, skipped, errorLogFile },
      'View migration completed'
    );

    await applyPostgresGrants({ postgresPool, config, logger });
  } finally {
    await mariaDbPool.end();
    await postgresPool.end();
  }
}
