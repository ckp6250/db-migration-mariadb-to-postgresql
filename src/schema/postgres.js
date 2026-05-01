import { mapMariaDbColumnType } from './type-mapping.js';
import { qualifiedName, quoteIdentifier } from '../utils/sql.js';

function defaultExpression(column) {
  const defaultValue = column.columnDefault;

  if (isGeneratedColumn(column)) {
    return '';
  }

  if (defaultValue === null || defaultValue === undefined) {
    return '';
  }

  if (/auto_increment/i.test(column.extra ?? '')) {
    return '';
  }

  const normalized = String(defaultValue).trim();
  const unquoted = normalized.replace(/^'(.*)'$/s, '$1');

  if (/^current_timestamp(\(\))?$/i.test(normalized)) {
    return ' DEFAULT CURRENT_TIMESTAMP';
  }

  if (/^NULL$/i.test(normalized)) {
    return '';
  }

  if (['date', 'datetime', 'timestamp'].includes(column.dataType) && unquoted.startsWith('0000-00-00')) {
    return '';
  }

  if (/^b'?[01]+'?$/i.test(normalized)) {
    return '';
  }

  return ` DEFAULT ${quoteLiteral(normalized)}`;
}

function quoteLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function hasComment(value) {
  return value !== null && value !== undefined && String(value).length > 0;
}

export function isGeneratedColumn(column) {
  return /generated/i.test(column.extra ?? '') || hasComment(column.generationExpression);
}

function referencedColumnNames(expression) {
  return [...String(expression ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1]);
}

function calledFunctionNames(expression) {
  return [...String(expression ?? '').matchAll(/\b([a-z_][a-z0-9_]*)\s*\(/gi)]
    .map((match) => match[1].toLowerCase());
}

function shouldStoreGeneratedColumnValue(column, columns = []) {
  const expression = column.generationExpression ?? '';
  const functions = calledFunctionNames(expression);

  if (functions.some((functionName) => functionName !== 'concat')) {
    return true;
  }

  const columnsByName = new Map(columns.map((candidate) => [candidate.columnName, candidate]));
  return referencedColumnNames(expression).some((columnName) => {
    const referencedColumn = columnsByName.get(columnName);
    return ['date', 'datetime', 'timestamp', 'time', 'year'].includes(referencedColumn?.dataType);
  });
}

export function isPostgresGeneratedColumn(column, columns = []) {
  return isGeneratedColumn(column)
    && hasComment(column.generationExpression)
    && !shouldStoreGeneratedColumnValue(column, columns);
}

function splitSqlArguments(argsText) {
  const args = [];
  let start = 0;
  let depth = 0;
  let quote = null;

  for (let index = 0; index < argsText.length; index += 1) {
    const char = argsText[index];
    const previous = argsText[index - 1];

    if (quote) {
      if (char === quote && previous !== '\\') {
        quote = null;
      }
      continue;
    }

    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      continue;
    }

    if (char === '(') {
      depth += 1;
      continue;
    }

    if (char === ')') {
      depth -= 1;
      continue;
    }

    if (char === ',' && depth === 0) {
      args.push(argsText.slice(start, index).trim());
      start = index + 1;
    }
  }

  args.push(argsText.slice(start).trim());
  return args.filter((arg) => arg.length > 0);
}

function findMatchingParen(sql, openParenIndex) {
  let depth = 0;
  let quote = null;

  for (let index = openParenIndex; index < sql.length; index += 1) {
    const char = sql[index];
    const previous = sql[index - 1];

    if (quote) {
      if (char === quote && previous !== '\\') {
        quote = null;
      }
      continue;
    }

    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      continue;
    }

    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;

      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
}

function transformFunctionCalls(sql, functionName, transformer) {
  const pattern = new RegExp(`\\b${functionName}\\s*\\(`, 'i');
  let output = '';
  let rest = sql;
  let match;

  while ((match = pattern.exec(rest)) !== null) {
    const openParenIndex = match.index + match[0].lastIndexOf('(');
    const closeParenIndex = findMatchingParen(rest, openParenIndex);

    if (closeParenIndex === -1) {
      break;
    }

    output += rest.slice(0, match.index);
    output += transformer(rest.slice(openParenIndex + 1, closeParenIndex));
    rest = rest.slice(closeParenIndex + 1);
  }

  return output + rest;
}

function parseWholeFunctionCall(sql, functionName) {
  const trimmed = String(sql).trim();
  const pattern = new RegExp(`^${functionName}\\s*\\(`, 'i');
  const match = pattern.exec(trimmed);

  if (!match) {
    return null;
  }

  const openParenIndex = match[0].lastIndexOf('(');
  const closeParenIndex = findMatchingParen(trimmed, openParenIndex);

  if (closeParenIndex !== trimmed.length - 1) {
    return null;
  }

  return splitSqlArguments(trimmed.slice(openParenIndex + 1, closeParenIndex));
}

function transformTimediffHoursPattern(sql) {
  return transformFunctionCalls(sql, 'replace', (argsText) => {
    const args = splitSqlArguments(argsText);

    if (args.length !== 3) {
      return `replace(${argsText})`;
    }

    const [leftExpression, searchValue, replaceValue] = args;
    const leftArgs = parseWholeFunctionCall(leftExpression, 'left');
    const isHalfHourReplace = /^':30'$/i.test(searchValue.trim()) && /^'\.50'$/i.test(replaceValue.trim());

    if (!leftArgs || leftArgs.length !== 2 || leftArgs[1].trim() !== '5' || !isHalfHourReplace) {
      return `replace(${argsText})`;
    }

    const timediffArgs = parseWholeFunctionCall(leftArgs[0], 'timediff');

    if (!timediffArgs || timediffArgs.length !== 2) {
      return `replace(${argsText})`;
    }

    return `(EXTRACT(EPOCH FROM ((${timediffArgs[0]})::timestamp - (${timediffArgs[1]})::timestamp)) / 3600.0)`;
  });
}

function transformTimediffCalls(sql) {
  return transformFunctionCalls(sql, 'timediff', (argsText) => {
    const args = splitSqlArguments(argsText);

    if (args.length !== 2) {
      return `timediff(${argsText})`;
    }

    return `to_char(((${args[0]})::timestamp - (${args[1]})::timestamp), 'HH24:MI:SS')`;
  });
}

function transformGeneratedExpression(expression) {
  const withTimediffHours = transformTimediffHoursPattern(expression);
  const withTimediff = transformTimediffCalls(withTimediffHours);
  const withConcat = transformFunctionCalls(withTimediff, 'concat', (argsText) => {
    const args = splitSqlArguments(argsText).map((arg) => `(${transformGeneratedExpression(arg)})::text`);
    return args.join(' || ');
  });

  return withConcat.replaceAll(/`([^`]+)`/g, (_match, identifier) => quoteIdentifier(identifier));
}

function expandGeneratedExpressionReferences(expression, columns, stack = []) {
  const generatedColumns = new Map(
    columns
      .filter((column) => column.generationExpression)
      .map((column) => [column.columnName, column])
  );

  return String(expression).replaceAll(/`([^`]+)`/g, (match, identifier) => {
    const referencedColumn = generatedColumns.get(identifier);

    if (!referencedColumn) {
      return match;
    }

    if (stack.includes(identifier)) {
      return match;
    }

    const expandedExpression = expandGeneratedExpressionReferences(
      referencedColumn.generationExpression,
      columns,
      [...stack, identifier]
    );

    return `(${expandedExpression})`;
  });
}

function generatedExpression(column, columns) {
  if (!isPostgresGeneratedColumn(column, columns)) {
    return '';
  }

  if (!hasComment(column.generationExpression)) {
    return '';
  }

  const expandedExpression = expandGeneratedExpressionReferences(
    column.generationExpression,
    columns,
    [column.columnName]
  );

  return ` GENERATED ALWAYS AS (${transformGeneratedExpression(expandedExpression)}) STORED`;
}

function columnDefinition(column, columns) {
  const type = mapMariaDbColumnType(column);
  const identity = /auto_increment/i.test(column.extra ?? '') ? ' GENERATED BY DEFAULT AS IDENTITY' : '';
  const generated = generatedExpression(column, columns);
  const nullable = column.isNullable === 'NO' && !['date', 'datetime', 'timestamp'].includes(column.dataType)
    && !isGeneratedColumn(column)
    ? ' NOT NULL'
    : '';

  return `${quoteIdentifier(column.columnName)} ${type}${identity}${generated}${defaultExpression(column)}${nullable}`;
}

export async function ensureSchema(client, schema) {
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`);
}

export async function dropTable(client, schema, tableName) {
  await client.query(`DROP TABLE IF EXISTS ${qualifiedName(schema, tableName)} CASCADE`);
}

export async function dropView(client, schema, viewName) {
  await client.query(`DROP VIEW IF EXISTS ${qualifiedName(schema, viewName)}`);
}

export async function dropRoutine(client, schema, routineName) {
  await client.query(`DROP ROUTINE IF EXISTS ${qualifiedName(schema, routineName)}`);
}

export async function dropTrigger(client, schema, tableName, triggerName) {
  await client.query(
    `DROP TRIGGER IF EXISTS ${quoteIdentifier(triggerName)} ON ${qualifiedName(schema, tableName)}`
  );
}

export async function truncateTable(client, schema, tableName) {
  await client.query(`TRUNCATE TABLE ${qualifiedName(schema, tableName)} RESTART IDENTITY CASCADE`);
}

export async function truncateTables(client, schema, tableNames) {
  if (tableNames.length === 0) {
    return;
  }

  const relationNames = tableNames.map((tableName) => qualifiedName(schema, tableName)).join(', ');
  await client.query(`TRUNCATE TABLE ${relationNames} RESTART IDENTITY CASCADE`);
}

export async function countTableRows(client, schema, tableName) {
  const result = await client.query(`SELECT COUNT(*)::bigint AS total FROM ${qualifiedName(schema, tableName)}`);
  return Number(result.rows[0]?.total ?? 0);
}

export async function listTableColumnTypes(client, schema, tableName) {
  const result = await client.query(
    `
      SELECT
        column_name AS "columnName",
        data_type AS "dataType",
        udt_name AS "udtName"
      FROM information_schema.columns
      WHERE table_schema = $1
        AND table_name = $2
      ORDER BY ordinal_position
    `,
    [schema, tableName]
  );

  return result.rows;
}

export async function disableTableTriggers(client, schema, tableName) {
  await client.query(`ALTER TABLE ${qualifiedName(schema, tableName)} DISABLE TRIGGER ALL`);
}

export async function enableTableTriggers(client, schema, tableName) {
  await client.query(`ALTER TABLE ${qualifiedName(schema, tableName)} ENABLE TRIGGER ALL`);
}

export async function createTable(client, schema, tableName, columns, primaryKeyColumns) {
  const definitions = columns.map((column) => columnDefinition(column, columns));

  if (primaryKeyColumns.length > 0) {
    definitions.push(`PRIMARY KEY (${primaryKeyColumns.map(quoteIdentifier).join(', ')})`);
  }

  await client.query(
    `CREATE TABLE IF NOT EXISTS ${qualifiedName(schema, tableName)} (${definitions.join(', ')})`
  );
}

export async function addPrimaryKey(client, schema, tableName, primaryKeyColumns) {
  if (!primaryKeyColumns || primaryKeyColumns.length === 0) {
    return;
  }

  await client.query(
    `ALTER TABLE ${qualifiedName(schema, tableName)} ADD PRIMARY KEY (${primaryKeyColumns.map(quoteIdentifier).join(', ')})`
  );
}

export async function createView(client, schema, viewName, viewDefinition) {
  await client.query(
    `CREATE OR REPLACE VIEW ${qualifiedName(schema, viewName)} AS ${viewDefinition}`
  );
}

export async function createRoutine(client, routineDefinition) {
  await client.query(routineDefinition);
}

export async function applyColumnComments(client, schema, tableName, columns) {
  let applied = 0;

  for (const column of columns) {
    if (!hasComment(column.columnComment)) {
      continue;
    }

    await client.query(
      `COMMENT ON COLUMN ${qualifiedName(schema, tableName)}.${quoteIdentifier(column.columnName)} IS ${quoteLiteral(column.columnComment)}`
    );
    applied += 1;
  }

  return applied;
}

export async function applyTableComment(client, schema, tableName, tableComment) {
  if (!hasComment(tableComment)) {
    return 0;
  }

  await client.query(
    `COMMENT ON TABLE ${qualifiedName(schema, tableName)} IS ${quoteLiteral(tableComment)}`
  );

  return 1;
}

export async function applyRoutineComment(client, schema, routine) {
  if (!hasComment(routine.routineComment)) {
    return 0;
  }

  const prokind = routine.routineType === 'PROCEDURE' ? 'p' : 'f';
  const rows = await client.query(
    `
      SELECT
        p.oid,
        pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc AS p
      JOIN pg_namespace AS n ON n.oid = p.pronamespace
      WHERE n.nspname = $1
        AND p.proname = $2
        AND p.prokind = $3
    `,
    [schema, routine.routineName, prokind]
  );

  const commentObject = routine.routineType === 'PROCEDURE' ? 'PROCEDURE' : 'FUNCTION';

  for (const row of rows.rows) {
    await client.query(
      `COMMENT ON ${commentObject} ${qualifiedName(schema, routine.routineName)}(${row.args ?? ''}) IS ${quoteLiteral(routine.routineComment)}`
    );
  }

  return rows.rowCount;
}

export async function createTrigger(client, triggerFunctionDefinition, triggerDefinition) {
  await client.query(triggerFunctionDefinition);
  await client.query(triggerDefinition);
}

export async function createIndexes(client, schema, tableName, indexes) {
  for (const index of indexes) {
    if (index.columns.some((column) => column.subPart)) {
      continue;
    }

    const unique = index.unique ? 'UNIQUE ' : '';
    const indexName = `${tableName}_${index.name}`.slice(0, 60);
    const columns = index.columns.map((column) => quoteIdentifier(column.name)).join(', ');

    await client.query(
      `CREATE ${unique}INDEX IF NOT EXISTS ${quoteIdentifier(indexName)} ON ${qualifiedName(schema, tableName)} (${columns})`
    );
  }
}

function referentialAction(rule) {
  const normalized = String(rule ?? '').trim().toUpperCase();

  if (['CASCADE', 'RESTRICT', 'SET NULL', 'SET DEFAULT', 'NO ACTION'].includes(normalized)) {
    return normalized;
  }

  return 'NO ACTION';
}

export async function createForeignKey(client, schema, foreignKey, options = {}) {
  const constraintName = `${foreignKey.tableName}_${foreignKey.name}`.slice(0, 60);
  const columns = foreignKey.columns.map(quoteIdentifier).join(', ');
  const referencedColumns = foreignKey.referencedColumns.map(quoteIdentifier).join(', ');
  const onUpdate = referentialAction(foreignKey.updateRule);
  const onDelete = referentialAction(foreignKey.deleteRule);
  const validation = options.notValid ? ' NOT VALID' : '';

  await client.query(
    `ALTER TABLE ${qualifiedName(schema, foreignKey.tableName)}
      ADD CONSTRAINT ${quoteIdentifier(constraintName)}
      FOREIGN KEY (${columns})
      REFERENCES ${qualifiedName(schema, foreignKey.referencedTableName)} (${referencedColumns})
      ON UPDATE ${onUpdate}
      ON DELETE ${onDelete}${validation}`
  );
}

export async function resetAutoIncrementSequences(client, schema, tableName, columns) {
  const autoIncrementColumns = columns.filter((column) => /auto_increment/i.test(column.extra ?? ''));
  const relationName = qualifiedName(schema, tableName);

  for (const column of autoIncrementColumns) {
    const maxResult = await client.query(
      `SELECT MAX(${quoteIdentifier(column.columnName)}) AS max_value FROM ${relationName}`
    );
    const maxValue = maxResult.rows[0]?.max_value;

    await client.query(
      'SELECT setval(pg_get_serial_sequence($1, $2), COALESCE($3::bigint, 1), $4)',
      [relationName, column.columnName, maxValue, maxValue !== null && maxValue !== undefined]
    );
  }
}
