import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { listRoutines } from '../schema/mariadb.js';
import { applyRoutineComment, createRoutine, dropRoutine, ensureSchema } from '../schema/postgres.js';
import { qualifiedName, quoteIdentifier } from '../utils/sql.js';
import { convertMariaDbSqlDefinition } from './view.js';
import { applyPostgresGrants } from '../db/postgres-privileges.js';

function logFileName(database) {
  const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  return path.join('logs', `routine-migration-${database}-${timestamp}.jsonl`);
}

async function createMigratedRoutine(postgresPool, schema, routineName, routineDefinition) {
  try {
    await createRoutine(postgresPool, routineDefinition);
  } catch (error) {
    if (!/cannot change return type|cannot change name of input parameter|cannot change whether a procedure has output parameters/i.test(error.message)) {
      throw error;
    }

    await dropRoutine(postgresPool, schema, routineName);
    await createRoutine(postgresPool, routineDefinition);
  }
}

async function appendErrorLog(filePath, entry) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(entry)}\n`);
}

function mapRoutineType(parameter) {
  const dataType = String(parameter.dataType ?? '').toLowerCase();
  const dtd = String(parameter.dtdIdentifier ?? '').toLowerCase();
  const length = parameter.characterMaximumLength;
  const precision = parameter.numericPrecision;
  const scale = parameter.numericScale;
  const datetimePrecision = parameter.datetimePrecision;

  if (['char', 'varchar'].includes(dataType)) {
    const typeLength = length ?? /\((\d+)\)/.exec(dtd)?.[1];
    return typeLength ? `${dataType}(${typeLength})` : dataType;
  }

  if (['tinytext', 'text', 'mediumtext', 'longtext', 'enum', 'set'].includes(dataType)) {
    return 'text';
  }

  if (dataType === 'tinyint') {
    return 'smallint';
  }

  if (dataType === 'smallint') {
    return /\bunsigned\b/.test(dtd) ? 'integer' : 'smallint';
  }

  if (['mediumint', 'int', 'integer'].includes(dataType)) {
    return /\bunsigned\b/.test(dtd) ? 'bigint' : 'integer';
  }

  if (dataType === 'bigint') {
    return 'bigint';
  }

  if (['decimal', 'numeric'].includes(dataType)) {
    const typePrecision = precision ?? /\((\d+)(?:,\s*(\d+))?\)/.exec(dtd)?.[1];
    const typeScale = scale ?? /\((\d+)(?:,\s*(\d+))?\)/.exec(dtd)?.[2];

    return typePrecision && typeScale !== null && typeScale !== undefined
      ? `numeric(${typePrecision}, ${typeScale})`
      : 'numeric';
  }

  if (dataType === 'float') {
    return 'real';
  }

  if (dataType === 'double') {
    return 'double precision';
  }

  if (dataType === 'date') {
    return 'date';
  }

  if (dataType === 'time') {
    return `time${formatPrecision(datetimePrecision)}`;
  }

  if (['datetime', 'timestamp'].includes(dataType)) {
    return `timestamp${formatPrecision(datetimePrecision)}`;
  }

  if (dataType === 'year') {
    return 'integer';
  }

  if (['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob'].includes(dataType)) {
    return 'bytea';
  }

  if (dataType === 'bit') {
    return dtd === 'bit(1)' ? 'boolean' : 'bit varying';
  }

  return {
    json: 'jsonb',
    bool: 'boolean',
    boolean: 'boolean',
    uuid: 'uuid'
  }[dataType] ?? 'text';
}

function formatPrecision(precision) {
  return precision === null || precision === undefined ? '' : `(${precision})`;
}

function buildParameters(routine) {
  return routine.parameters.map((parameter) => {
    const mode = String(parameter.parameterMode ?? 'IN').toUpperCase();
    const pgMode = mode === 'INOUT' ? 'INOUT ' : mode === 'OUT' ? 'OUT ' : '';

    return `${pgMode}${formatVariableName(parameter.parameterName)} ${mapRoutineType(parameter)}`;
  }).join(', ');
}

function formatVariableName(name) {
  const value = String(name);

  if (/^".*"$/s.test(value)) {
    return quoteIdentifier(value.slice(1, -1).replaceAll('""', '"'));
  }

  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    return value.toLowerCase();
  }

  return quoteIdentifier(value);
}

function normalizeMysqlSetInserts(body) {
  return body.replaceAll(
    /\b(insert|replace)\s+into\s+([\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s+(?:set\s+)?([^;]*?(?:[\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s*(?:=|:=)\s*[^;]+);/giu,
    (match, command, tableName, assignmentsText) => {
      if (/\bselect\b|\bvalues\b|\(/i.test(assignmentsText.slice(0, 20))) {
        return match;
      }

      const assignments = splitTopLevel(assignmentsText);
      const columns = [];
      const values = [];

      for (const assignment of assignments) {
        const separator = assignment.includes(':=') ? ':=' : '=';
        const separatorIndex = assignment.indexOf(separator);

        if (separatorIndex === -1) {
          return match;
        }

        columns.push(assignment.slice(0, separatorIndex).trim());
        values.push(assignment.slice(separatorIndex + separator.length).trim());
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

function normalizeMysqlControlSyntax(body) {
  return normalizePreparedStatements(body)
    .replaceAll(/^\s*"CONTINUE HANDLER FOR NOT FOUND SET done =" text;\s*$/gim, '')
    .replaceAll(/^\s*CONTINUE HANDLER FOR NOT FOUND SET\s+[\p{L}_][\p{L}\p{N}_]*\s*=\s*[^;]+;\s*$/gimu, '')
    .replaceAll(/^\s*DECLARE\s+CONTINUE\s+HANDLER\s+FOR\s+SQLSTATE\s+'[^']+'\s+SET\s+[\p{L}_][\p{L}\p{N}_]*\s*=\s*[^;]+;\s*$/gimu, '')
    .replaceAll(/^\s*DROP\s+TRIGGER\s+"[^"]+"\s*;\s*$/gimu, '')
    .replaceAll(/^\s*flush\s+\w+\s*;\s*$/gim, '')
    .replaceAll(/\bcollate\s+utf8mb4_unicode_ci\b/gi, '')
    .replaceAll(/\bENGINE\s*=\s*\w+\b/gi, '')
    .replaceAll(/\buser\b/g, '"user"')
    .replaceAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?=LOOP\b)/gi, '<<$1>>\n')
    .replaceAll(/\bLEAVE\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gi, 'EXIT $1;')
    .replaceAll(/\bUNTIL\s+(.+?)\s+END\s+LOOP\s*;/gis, 'EXIT WHEN $1;\nEND LOOP;')
    .replaceAll(/\bEND\s+LOOP\s+[A-Za-z_][A-Za-z0-9_]*\s*;/gi, 'END LOOP;')
    .replaceAll(/\bDEALLOCATE\s+PREPARE\s+[\p{L}_][\p{L}\p{N}_]*\s*;/giu, '')
    .replaceAll(/\bSTART\s+TRANSACTION\s*;/giu, '')
    .replaceAll(/\bCOMMIT\s*;/giu, '')
    .replaceAll(/\bROLLBACK\s*;/giu, '')
    .replaceAll(/\bGET_LOCK\s*\([^)]*\)\s*=\s*1/giu, 'true')
    .replaceAll(/\bstrpos\s*\(([^()]+(?:\([^()]*\)[^()]*)*)\)(?=\s*(?:AND\b|OR\b|THEN\b|;|$))/giu, 'strpos($1) > 0')
    .replaceAll(/\bDO\s+RELEASE_LOCK\s*\([^)]*\)\s*;/giu, '')
    .replaceAll(/\bRELEASE_LOCK\s*\([^)]*\)\s*;/giu, '')
    .replaceAll(/,\s*\(\s*SELECT\s+[\p{L}_][\p{L}\p{N}_]*\s*:=\s*[^)]+\)\s+AS\s+[\p{L}_][\p{L}\p{N}_]*/giu, '')
    .replaceAll(/\(\s*SELECT\s+([\p{L}_][\p{L}\p{N}_]*)\s*:=\s*(.+?)\s*\)\s+([A-Za-z_][A-Za-z0-9_]*)/giu, '(SELECT $2 AS $1) $3')
    .replaceAll(/\(([\p{L}_][\p{L}\p{N}_]*)\s*:=\s*\1\s*\+\s*1\)\s+AS\s+([\p{L}_][\p{L}\p{N}_]*)/giu, 'row_number() over () AS $2')
    .replaceAll(
      /string_agg\s*\(([^,()]+),\s*' '\s*,\s*(.+?)::text,\s*','\s+ORDER\s+BY\s+([^)]+)\)/giu,
      "string_agg(CONCAT($1, ' ', $2)::text, ',' ORDER BY $3)"
    )
    .replaceAll(/\b0\.(submoney|salemoney)\b/giu, 'sum(d.$1) AS $1')
    .replaceAll(/\bGROUP\s+BY\s+([^;]+?)\s+WITH\s+ROLLUP/giu, (_match, groupByText) => {
      const normalized = groupByText.replaceAll(/\s+(ASC|DESC)\b/gi, '');
      return `GROUP BY ${normalized}`;
    })
    .replaceAll(/\bUPDATE\s+([\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s+([\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s*:=/giu, 'UPDATE $1 SET $2 =')
    .replaceAll(/SIGNAL\s+SQLSTATE\s+'[^']+'\s+MESSAGE_TEXT\s*:=\s*([^,;]+)\s*,\s*MYSQL_ERRNO\s*=\s*[^;]+;/gis, 'RAISE EXCEPTION USING MESSAGE = $1;');
}

function normalizeQuotedAssignments(body) {
  return body
    .replaceAll(/""user""/gu, '"user"')
    .replaceAll(
      /(:=|=)\s*"((?:[^"]|"")*)"\s*;/gu,
      (_match, operator, value) => `${operator} '${value.replaceAll("'", "''")}' ;`
    )
    .replaceAll(
      /(:=|=)\s*"([\s\S]*?)"\s*;/gu,
      (_match, operator, value) => `${operator} $mig$${value}$mig$;`
    );
}

function normalizeInsertIgnore(body) {
  return body.replaceAll(
    /\bINSERT\s+IGNORE\s+INTO\s+([\s\S]*?)(?=;)/giu,
    'INSERT INTO $1 ON CONFLICT DO NOTHING'
  );
}

function normalizeMigrationArtifacts(body) {
  return body.replaceAll('$mig$', '"');
}

function normalizeGroupByDirections(body) {
  return body.replaceAll(
    /\bGROUP\s+BY\s+([\s\S]*?)(?=(?:\bHAVING\b|\bORDER\s+BY\b|\bLIMIT\b|\bUNION\b|;))/giu,
    (_match, groupByText) => `GROUP BY ${groupByText.replaceAll(/\s+(ASC|DESC)\b/gi, '')}`
  );
}

function normalizePreparedStatements(body) {
  const preparedStatements = new Map();
  let normalized = body.replaceAll(
    /\bPREPARE\s+([\p{L}_][\p{L}\p{N}_]*)\s+FROM\s+([\p{L}_][\p{L}\p{N}_]*)\s*;/giu,
    (_match, statementName, sqlVariable) => {
      preparedStatements.set(statementName.toLowerCase(), sqlVariable);
      return '';
    }
  );

  normalized = normalized.replaceAll(
    /\bEXECUTE\s+([\p{L}_][\p{L}\p{N}_]*)(?:\s+USING\s+[\s\S]*?)?\s*;/giu,
    (_match, statementName) => `EXECUTE ${preparedStatements.get(statementName.toLowerCase()) ?? statementName};`
  );

  return normalized;
}

function normalizeRoutineBody(routine, sourceDatabase, targetSchema) {
  const userVariables = new Map();
  const reservedNames = new Set(
    routine.parameters.map((parameter) => String(parameter.parameterName ?? '').toLowerCase()).filter(Boolean)
  );
  let convertedBody = convertMariaDbSqlDefinition(
    routine.routineDefinition ?? '',
    sourceDatabase,
    targetSchema
  )
    .replaceAll(/\belseif\b/gi, 'ELSIF')
    .replaceAll(/\blimit\s+(\d+)\s*,\s*(\d+)/gi, 'LIMIT $2 OFFSET $1')
    .replaceAll(/\bdrop\s+temporary\s+table\b/gi, 'DROP TABLE')
    .replaceAll(/\bset\s+(?:session\s+|global\s+)?group_concat_max_len\s*=\s*\d+\s*;?/gi, '')
    .replaceAll(/\buser\s*\(\s*\)/gi, 'current_user')
    .replaceAll(/\bdatabase\s*\(\s*\)/gi, 'current_database()')
    .replaceAll(/\bsubstring_index\s*\(([^,()]+),\s*([^,()]+),\s*([0-9]+)\s*\)/gi, 'split_part($1, $2, $3)')
    .replaceAll(/\bCONVERT\s*\(\s*([\s\S]*?)\s+USING\s+[A-Za-z0-9_]+\s*\)/giu, '$1')
    .replaceAll(/\bSIGNED\b/g, 'integer')
    .replaceAll(/\bAUTO_INCREMENT\b/gi, '')
    .replaceAll(/\brand\s*\(\s*\)/gi, 'random()')
    .replaceAll(/\bchar\s*\(/gi, 'chr(')
    .replaceAll(/\bREPLACE\s+INTO\b/gi, 'INSERT INTO')
    .replaceAll(/""/g, "''")
    .replaceAll(/\bAS\s+'([^']+)'/giu, (_match, alias) => `AS ${quoteIdentifier(alias)}`)
    .replaceAll(/\bwhile\s+(.+?)\s+do\b/gi, 'WHILE $1 LOOP')
    .replaceAll(/\bend\s+while\b/gi, 'END LOOP')
    .replaceAll(/\brepeat\b/gi, 'LOOP')
    .replaceAll(/\buntil\s+(.+?)\s+end\s+repeat\b/gi, 'EXIT WHEN $1; END LOOP')
    .replaceAll(/^\s*set\s+foreign_key_checks\s*=\s*[01]\s*;?/gim, '')
    .replaceAll(/\bJSON_VALID\s*\(([^)]+)\)\s*=\s*0/gi, 'NOT (($1) IS JSON)')
    .replaceAll(/\bJSON_VALID\s*\(([^)]+)\)\s*=\s*1/gi, '(($1) IS JSON)')
    .replaceAll(/\bJSON_VALID\s*\(([^)]+)\)/gi, '(($1) IS JSON)')
    .replaceAll(/\bJSON_VALUE\s*\(\s*([^,]+)\s*,\s*'\$\.([^']+)'\s*\)/gi, `jsonb_extract_path_text(($1)::jsonb, '$2')`)
    .replaceAll(/\bJSON_EXISTS\s*\(\s*([^,]+)\s*,\s*"\$\.([^"]+)"\s*\)/gi, `(($1)::jsonb ? '$2')`)
    .replaceAll(/\bJSON_EXISTS\s*\(\s*([^,]+)\s*,\s*'\$\.([^']+)'\s*\)/gi, `(($1)::jsonb ? '$2')`)
    .replaceAll(/\bcall\s+raise\s*\(\s*\d+\s*,\s*(.+?)\s*\)\s*;/gis, 'RAISE EXCEPTION USING MESSAGE = $1;')
    .replaceAll(/@([\p{L}_][\p{L}\p{N}_]*)/gu, (_match, variableName) => {
      userVariables.set(variableName.toLowerCase(), 'text');
      return variableName.toLowerCase();
    })
    .replaceAll(/(^|;)\s*set\s+([\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s*=/gimu, '$1$2 :=')
    .replaceAll(/\belse\s+set\s+([\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s*=/gimu, 'ELSE $1 :=')
    .replaceAll(/\bif\s*\(([^;\n]+)\)\s*then\b/gi, 'IF $1 THEN')
    .replaceAll(/\bisnull\s*\(([^()]+)\)/gi, '($1 IS NULL)');

  convertedBody = collectImplicitVariableDeclarations(convertedBody, userVariables, reservedNames);

  convertedBody = normalizeCreateTableAs(
    normalizeMultiTableUpdates(
      normalizeGroupByDirections(
        normalizeInsertIgnore(
          normalizeQuotedAssignments(
            normalizeMysqlControlSyntax(normalizeMysqlSetInserts(convertedBody))
          )
        )
      )
    )
  );

  convertedBody = normalizeMigrationArtifacts(convertedBody);

  const body = normalizeDeclarations(convertedBody.trim(), userVariables);

  if (/^declare\b/i.test(body)) {
    return body;
  }

  if (/^begin\b/i.test(body)) {
    return body;
  }

  if (/^return\b/i.test(body)) {
    return `BEGIN\n  ${body.endsWith(';') ? body : `${body};`}\nEND`;
  }

  if (routine.routineType === 'PROCEDURE') {
    return `BEGIN\n  ${body}\nEND`;
  }

  return `BEGIN\n  ${body.endsWith(';') ? body : `${body};`}\nEND`;
}

function normalizeDeclarations(body, userVariables = new Map()) {
  const beginMatch = /^begin\b/i.exec(body);

  if (!beginMatch) {
    return fixMalformedDeclarations(addUserVariableDeclarations(body, userVariables));
  }

  let rest = body.slice(beginMatch[0].length).trimStart();
  const declarations = [];
  const seenDeclarations = new Set();

  while (/^declare\b/i.test(rest)) {
    const statementEnd = rest.indexOf(';');

    if (statementEnd === -1) {
      break;
    }

    for (const declaration of convertDeclareStatement(rest.slice(0, statementEnd + 1)).split('\n  ')) {
      const declarationKey = declarationNameKey(declaration);

      if (declarationKey && seenDeclarations.has(declarationKey)) {
        continue;
      }

      if (declarationKey) {
        seenDeclarations.add(declarationKey);
      }

      declarations.push(declaration);
    }
    rest = rest.slice(statementEnd + 1).trimStart();
  }

  if (declarations.length === 0) {
    return fixMalformedDeclarations(addUserVariableDeclarations(body, userVariables));
  }

  return fixMalformedDeclarations(addUserVariableDeclarations(
    `DECLARE\n  ${declarations.join('\n  ')}\nBEGIN\n  ${rest}`,
    userVariables
  ));
}

function declarationNameKey(declaration) {
  const match = /^\s*("?[\p{L}_][\p{L}\p{N}_]*"?)/u.exec(declaration);
  return match ? match[1].replaceAll('"', '').toLowerCase() : null;
}

function addUserVariableDeclarations(body, userVariables) {
  if (userVariables.size === 0) {
    return body;
  }

  const existingDeclarations = extractDeclaredVariableNames(body);

  const declarations = [...userVariables.entries()]
    .filter(([variableName]) => !existingDeclarations.has(variableName))
    .map(([variableName, variableType]) => `${formatVariableName(variableName)} ${variableType};`)
    .join('\n  ');

  if (!declarations) {
    return body;
  }

  if (/^declare\b/i.test(body)) {
    return body.replace(/^declare\b/i, `DECLARE\n  ${declarations}`);
  }

  if (/^begin\b/i.test(body)) {
    return `DECLARE\n  ${declarations}\n${body}`;
  }

  return body;
}

function convertDeclareStatement(statement) {
  const trimmedStatement = statement.trim();
  const cursorMatch = /^declare\s+(.+?\s+cursor\s+for\s+.+?)\s*;?$/is.exec(trimmedStatement);

  if (cursorMatch) {
    return `${cursorMatch[1].trim()};`;
  }

  const body = trimmedStatement.replace(/^declare\s+/i, '').replace(/;$/u, '').trim();
  const expandedDeclarations = expandMixedDeclarations(body);

  if (expandedDeclarations) {
    return expandedDeclarations;
  }

  const defaultMatch = /^(.*?)\s+(?:default|=)\s+(.+)$/is.exec(body);
  const declarationHead = (defaultMatch ? defaultMatch[1] : body).trim();
  const defaultValue = defaultMatch?.[2];

  const match = /^(.*?)\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)(\s*\([^)]*\))?$/is.exec(declarationHead);

  if (!match) {
    return trimmedStatement;
  }

  const [, namesText, dataType, detail = ''] = match;
  const type = mapRoutineType({
      dataType,
      dtdIdentifier: `${dataType}${detail}`
    });
  const defaultExpression = defaultValue ? ` DEFAULT ${defaultValue.trim()}` : '';

  return splitTopLevel(namesText)
    .map((name) => `${formatVariableName(name.trim())} ${type}${defaultExpression};`)
    .join('\n  ');
}

function collectImplicitVariableDeclarations(body, userVariables, reservedNames = new Set()) {
  body.replaceAll(/\b([\p{L}_][\p{L}\p{N}_]*)\s*:=\s*([^;]+);/gu, (_match, variableName, expression) => {
    const normalizedName = variableName.toLowerCase();

    if (!reservedNames.has(normalizedName) && !userVariables.has(normalizedName)) {
      userVariables.set(normalizedName, inferImplicitVariableType(variableName, expression));
    }

    return _match;
  });

  return body
    .replaceAll(/\bset\s+max_sp_recursion_depth\s*=\s*\d+\s*;?/giu, '')
    .replaceAll(/\b(insert(?:\s+into)?|replace(?:\s+into)?)\s+([\p{L}_][\p{L}\p{N}_]*|"[^"]+")\s+set\s+([^;]+);/giu, (_match, command, tableName, assignmentsText) => {
      const assignments = splitTopLevel(assignmentsText);
      const columns = [];
      const values = [];

      for (const assignment of assignments) {
        const separator = assignment.includes(':=') ? ':=' : '=';
        const separatorIndex = assignment.indexOf(separator);

        if (separatorIndex === -1) {
          return _match;
        }

        columns.push(assignment.slice(0, separatorIndex).trim());
        values.push(assignment.slice(separatorIndex + separator.length).trim());
      }

      const conflictClause = command.toLowerCase().startsWith('replace') ? ' ON CONFLICT DO NOTHING' : '';
      return `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES (${values.join(', ')})${conflictClause};`;
    })
    .replaceAll(/\bCREATE\s+INDEX\s+([^\s]+)\s+USING\s+([A-Za-z]+)\s+ON\s+([^\s(]+)\s*\(([^)]+)\)\s*;/giu, 'CREATE INDEX $1 ON $3 USING $2 ($4);')
    .replaceAll(/\bselect\s+count\s*\(\s*\*\s*\)\s+into\s+([\p{L}_][\p{L}\p{N}_]*)\s+(.+?)\s+limit\s+1\s*;/giu, 'select count(*) into $1 $2;')
    .replaceAll(/^\s*"([\p{L}_][\p{L}\p{N}_]*)\s+([A-Za-z]+)\s*(\([^)]*\))"\s+text(?:\s+DEFAULT\s+([^;]+))?;/gimu, (_match, variableName, dataType, detail = '', defaultValue) => {
      const type = mapRoutineType({
        dataType,
        dtdIdentifier: `${dataType}${detail}`
      });
      return `${formatVariableName(variableName)} ${type}${defaultValue ? ` DEFAULT ${defaultValue.trim()}` : ''};`;
    });
}

function extractDeclaredVariableNames(body) {
  const existingDeclarations = new Set();
  const declareMatch = /^declare\b([\s\S]*?)\bbegin\b/iu.exec(body);

  if (!declareMatch) {
    return existingDeclarations;
  }

  for (const line of declareMatch[1].split('\n')) {
    const match = /^\s*("?[\p{L}_][\p{L}\p{N}_]*"?)/u.exec(line.trim());

    if (match) {
      existingDeclarations.add(match[1].replaceAll('"', '').toLowerCase());
    }
  }

  return existingDeclarations;
}

function fixMalformedDeclarations(body) {
  return body.replaceAll(
    /^\s*"([\p{L}_][\p{L}\p{N}_]*)\s+([A-Za-z]+)\s*(\([^)]*\))"\s+text(?:\s+DEFAULT\s+([^;]+))?;/gimu,
    (_match, variableName, dataType, detail = '', defaultValue) => {
      const type = mapRoutineType({
        dataType,
        dtdIdentifier: `${dataType}${detail}`
      });
      return `${formatVariableName(variableName)} ${type}${defaultValue ? ` DEFAULT ${defaultValue.trim()}` : ''};`;
    }
  );
}

function inferImplicitVariableType(variableName, expression = '') {
  const normalizedExpression = String(expression).trim();

  if (/^'.*'$|^".*"$/.test(normalizedExpression) || /\bconcat\s*\(/iu.test(normalizedExpression)) {
    return 'text';
  }

  if (
    /[-+]?\d/.test(normalizedExpression)
    || /[+\-*/]/.test(normalizedExpression)
    || new RegExp(`\\b${escapeRegExp(variableName)}\\b\\s*[+\\-*/]`, 'iu').test(normalizedExpression)
    || /\bround\s*\(|\bcount\s*\(|\bsum\s*\(|\bavg\s*\(|\bcoalesce\s*\(|\bcast\s*\(/iu.test(normalizedExpression)
  ) {
    return 'numeric DEFAULT 0';
  }

  return 'text';
}

function expandMixedDeclarations(body) {
  const segments = splitTopLevel(body).map((segment) => segment.trim()).filter(Boolean);

  if (segments.length <= 1) {
    return null;
  }

  const declarations = [];
  let currentType = null;
  let currentDefault = '';

  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const parsed = parseDeclarationSegment(segments[index]);

    if (parsed) {
      currentType = parsed.type;
      currentDefault = parsed.defaultExpression;

      for (let nameIndex = parsed.names.length - 1; nameIndex >= 0; nameIndex -= 1) {
        declarations.push(`${formatVariableName(parsed.names[nameIndex])} ${currentType}${currentDefault};`);
      }

      continue;
    }

    if (!currentType) {
      return null;
    }

    declarations.push(`${formatVariableName(segments[index])} ${currentType}${currentDefault};`);
  }

  return declarations.reverse().join('\n  ');
}

function parseDeclarationSegment(segment) {
  const defaultMatch = /^(.*?)\s+(?:default|=)\s+(.+)$/is.exec(segment);
  const declarationHead = (defaultMatch ? defaultMatch[1] : segment).trim();
  const defaultExpression = defaultMatch ? ` DEFAULT ${defaultMatch[2].trim()}` : '';
  const match = /^(.*?)\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)(\s*\([^)]*\))?$/is.exec(declarationHead);

  if (!match) {
    return null;
  }

  const [, namesText, dataType, detail = ''] = match;

  return {
    names: splitTopLevel(namesText).map((name) => name.trim()).filter(Boolean),
    type: mapRoutineType({
      dataType,
      dtdIdentifier: `${dataType}${detail}`
    }),
    defaultExpression
  };
}

function normalizeCreateTableAs(body) {
  return body
    .replaceAll(
      /\bCREATE\s+(TEMPORARY\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?([^\s(]+)\s+SELECT\b/giu,
      'CREATE $1TABLE $2$3 AS SELECT'
    )
    .replaceAll(
      /\bCREATE\s+(TEMPORARY\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?([^\s(]+)\s*\(([\s\S]*?)\)\s+AS\s+SELECT\b/giu,
      'CREATE $1TABLE $2$3 AS SELECT'
    )
    ;
}

function normalizeMultiTableUpdates(body) {
  return body
    .replaceAll(
      /\bUPDATE\s+([^\s,;]+(?:\s+[^\s,;]+)?)\s*,\s*(\([\s\S]*?\)\s+[A-Za-z_][A-Za-z0-9_]*|[^\s;]+(?:\s+[^\s;]+)?)\s+SET\s+([\s\S]*?)\s+WHERE\s+([\s\S]*?);/giu,
      (_match, targetSpec, sourceSpec, assignmentsText, whereClause) => {
        const targetParts = targetSpec.trim().split(/\s+/u);
        const targetTable = targetParts[0];
        const targetAlias = targetParts[targetParts.length - 1];
        const targetPrefixes = new Set([`${targetTable}.`, `${targetAlias}.`]);
        const assignments = splitTopLevel(assignmentsText)
          .map((assignment) => assignment.trim())
          .filter(Boolean)
          .map((assignment) => {
            let normalized = assignment;

            for (const prefix of targetPrefixes) {
              normalized = normalized.replace(new RegExp(`^${escapeRegExp(prefix)}`, 'u'), '');
            }

            return normalized;
          });

        return `UPDATE ${targetSpec} SET ${assignments.join(', ')} FROM ${sourceSpec} WHERE ${whereClause.trim()};`;
      }
    )
    .replaceAll(
      /\bUPDATE\s+([A-Za-z_][A-Za-z0-9_]*)\s+SET\s+([^;]*?)\s+WHERE\s+([^;]*?)\s+LIMIT\s+1\s*;/giu,
      'WITH __target AS (SELECT ctid FROM $1 WHERE $3 LIMIT 1) UPDATE $1 SET $2 WHERE ctid IN (SELECT ctid FROM __target);'
    );
}

function escapeRegExp(value) {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildRoutineOverride(routine, targetSchema) {
  switch (routine.routineName) {
    case 'func_getUpdateStr':
      return `CREATE OR REPLACE FUNCTION ${qualifiedName(targetSchema, routine.routineName)}(vtable varchar(100), vfield varchar(100), voldno varchar(100), vnewno varchar(100))
RETURNS text
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  vret text;
BEGIN
  WITH commands AS (
    SELECT format('UPDATE %I SET %I = %L WHERE %I = %L;', vtable, vfield, vnewno, vfield, voldno) AS cmd
    UNION ALL
    SELECT format(
      'UPDATE %I SET %I = %L WHERE %I = %L;',
      child_kcu.table_name,
      child_kcu.column_name,
      vnewno,
      child_kcu.column_name,
      voldno
    ) AS cmd
    FROM information_schema.table_constraints parent_tc
    JOIN information_schema.key_column_usage parent_kcu
      ON parent_kcu.constraint_schema = parent_tc.constraint_schema
     AND parent_kcu.constraint_name = parent_tc.constraint_name
     AND parent_kcu.table_schema = parent_tc.table_schema
     AND parent_kcu.table_name = parent_tc.table_name
    JOIN information_schema.referential_constraints rc
      ON rc.unique_constraint_schema = parent_tc.constraint_schema
     AND rc.unique_constraint_name = parent_tc.constraint_name
    JOIN information_schema.key_column_usage child_kcu
      ON child_kcu.constraint_schema = rc.constraint_schema
     AND child_kcu.constraint_name = rc.constraint_name
     AND child_kcu.ordinal_position = parent_kcu.ordinal_position
    WHERE parent_tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE')
      AND parent_kcu.table_schema = current_schema()
      AND parent_kcu.table_name = vtable
      AND parent_kcu.column_name = vfield
  )
  SELECT string_agg(cmd, ' ') INTO vret
  FROM commands;

  RETURN COALESCE(vret, '');
END
$$`;

    case 'proc_變更代碼':
      return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(vtable varchar(100), vfield varchar(100), voldno varchar(255), vnewno varchar(255))
LANGUAGE plpgsql
AS $$
DECLARE
  command_text text;
BEGIN
  FOR command_text IN
    WITH commands AS (
      SELECT format('UPDATE %I SET %I = %L WHERE %I = %L;', vtable, vfield, vnewno, vfield, voldno) AS cmd
      UNION ALL
      SELECT format(
        'UPDATE %I SET %I = %L WHERE %I = %L;',
        child_kcu.table_name,
        child_kcu.column_name,
        vnewno,
        child_kcu.column_name,
        voldno
      ) AS cmd
      FROM information_schema.table_constraints parent_tc
      JOIN information_schema.key_column_usage parent_kcu
        ON parent_kcu.constraint_schema = parent_tc.constraint_schema
       AND parent_kcu.constraint_name = parent_tc.constraint_name
       AND parent_kcu.table_schema = parent_tc.table_schema
       AND parent_kcu.table_name = parent_tc.table_name
      JOIN information_schema.referential_constraints rc
        ON rc.unique_constraint_schema = parent_tc.constraint_schema
       AND rc.unique_constraint_name = parent_tc.constraint_name
      JOIN information_schema.key_column_usage child_kcu
        ON child_kcu.constraint_schema = rc.constraint_schema
       AND child_kcu.constraint_name = rc.constraint_name
       AND child_kcu.ordinal_position = parent_kcu.ordinal_position
      WHERE parent_tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE')
        AND parent_kcu.table_schema = current_schema()
        AND parent_kcu.table_name = vtable
        AND parent_kcu.column_name = vfield
    )
    SELECT cmd FROM commands
  LOOP
    EXECUTE command_text;
  END LOOP;
END
$$`;

    case 'proc_建立帳號':
      return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(vusers varchar(1024), vdatabase varchar(100), vpassword varchar(100))
LANGUAGE plpgsql
AS $$
DECLARE
  rec record;
  role_name text;
BEGIN
  FOR rec IN
    SELECT comperson.personid
    FROM comperson
    WHERE comperson.personid <> '0'
      AND comperson.personid <> func_getloginer()
      AND comperson.isclosed = 0
      AND (
        comperson.autoinc_id::text = ANY(string_to_array(vUsers, ','))
        OR comperson.personid::text = ANY(string_to_array(vUsers, ','))
      )
  LOOP
    role_name := rec.personid || '#' || vDataBase;

    BEGIN
      EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', role_name, vPassword);
    EXCEPTION
      WHEN duplicate_object THEN
        EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', role_name, vPassword);
    END;

    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', vDataBase, role_name);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', current_schema(), role_name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', current_schema(), role_name);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', current_schema(), role_name);
    EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO %I', current_schema(), role_name);

    UPDATE comperson
    SET "password" = vPassword
    WHERE personid = rec.personid;
  END LOOP;
END
$$`;

    case 'proc_export_csv':
      return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(vschema varchar(200), vtable varchar(200), vfilepath varchar(2000))
LANGUAGE plpgsql
AS $$
BEGIN
  EXECUTE format(
    'COPY (SELECT * FROM %I.%I) TO %L WITH (FORMAT csv, HEADER true, ENCODING ''UTF8'')',
    COALESCE(NULLIF(vSchema, ''), current_schema()),
    vTable,
    vFilePath
  );
END
$$`;

    case 'proc_合併客戶及廠商':
      return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}()
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM comcustconn
  WHERE autoinc_id IN (
    SELECT autoinc_id
    FROM (
      SELECT max(autoinc_id) AS autoinc_id
      FROM comcustconn
      GROUP BY custid, left(cname, 3)
      HAVING count(*) > 1
    ) duplicates
  );
END
$$`;

    case 'proc_指定列印':
      return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(vtable varchar(100), vgroup varchar(1024), vprinttype integer)
LANGUAGE plpgsql
AS $$
BEGIN
  CASE vTable
    WHEN 'ordermain' THEN
      SELECT ordermain.*, ordersub.*
      FROM ordermain
      LEFT JOIN ordersub ON ordersub.billno = ordermain.billno
      WHERE strpos(vGroup, CONCAT(',', ordermain.autoinc_id, ',')) > 0
         OR ordermain.billno::text = ANY(string_to_array(vGroup, ','))
      ORDER BY ordermain.billdate, ordermain.billno, ordersub.seqno, ordersub.autoinc_id;

    WHEN 'inventorymain' THEN
      IF vPrintType = 3 THEN
        UPDATE inventorymain
        SET isprinted = true
        WHERE strpos(vGroup, billno) > 0
           OR billno::text = ANY(string_to_array(vGroup, ','));
      ELSE
        SELECT main.*, sub.*
        FROM inventorymain AS main
        LEFT JOIN inventorysub AS sub ON sub.billno = main.billno
        WHERE (
          strpos(vGroup, main.billno) > 0
          OR main.billno::text = ANY(string_to_array(vGroup, ','))
        )
          AND main.ischecked = 0
          AND COALESCE(main.flag, 1) = 1
        ORDER BY main.billdate, sub.billno, sub.seqno, sub.autoinc_id;
      END IF;

    WHEN 'stkinvomain' THEN
      IF vPrintType = 3 THEN
        UPDATE stkinvomain
        SET isprinted = true
        WHERE strpos(vGroup, invoiceno) > 0
           OR invoiceno::text = ANY(string_to_array(vGroup, ','));
      ELSE
        SELECT stkinvomain.*, inventorymain.*, inventorysub.*
        FROM stkinvomain
        LEFT JOIN inventorymain ON inventorymain.invoiceno = stkinvomain.invoiceno
        LEFT JOIN inventorysub ON inventorysub.billno = inventorymain.billno
        WHERE (
          strpos(vGroup, stkinvomain.invoiceno) > 0
          OR stkinvomain.invoiceno::text = ANY(string_to_array(vGroup, ','))
        )
          AND stkinvomain.invoiceno <> ''
        ORDER BY stkinvomain.invoicedate, stkinvomain.invoiceno, inventorysub.seqno, inventorysub.autoinc_id;
      END IF;

    ELSE
      EXECUTE format(
        'SELECT * FROM %I WHERE %I::text = ANY(string_to_array($1, '',''))',
        vTable,
        'billno'
      ) USING vGroup;
  END CASE;
END
$$`;

    case 'proc_損益表':
      return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(vyear integer)
LANGUAGE plpgsql
AS $$
DECLARE
  bdate date := make_date(vYear, 1, 1);
  departids varchar(100) := func_get_department_by_loginuser();
  ldate date;
  "營業成本" numeric := 0;
  "營業收入合計" numeric := 0;
  "營業毛利" numeric := 0;
  "營業費用合計" numeric := 0;
  "營業淨利" numeric := 0;
  "營業外收入小計" numeric := 0;
  "營業外費用小計" numeric := 0;
  "營業外損益" numeric := 0;
  "所得稅費用小計" numeric := 0;
  "本期損益" numeric := 0;
BEGIN
  SELECT "運算截止日"
  INTO ldate
  FROM accsys
  WHERE "會計年度" = vYear
    AND "操作者" = func_getloginer()
  LIMIT 1;

  IF ldate IS NULL THEN
    SELECT
      '請先執行試算表' AS "項目",
      0::numeric AS "金額",
      0::numeric AS "小計",
      0::numeric AS "合計",
      0::numeric AS "百分比",
      1::integer AS "標題";
    RETURN;
  END IF;

  DROP TABLE IF EXISTS "accvoucherTmp";
  CREATE TEMPORARY TABLE "accvoucherTmp" AS
  SELECT
    av.subjectid,
    SUM(av.subamount * CASE WHEN av.dc = asub.dc THEN 1 ELSE -1 END) AS subamount,
    asub.dc
  FROM accvoucher AS av
  JOIN accsubject AS asub ON asub.subjectid = av.subjectid
  WHERE av.date BETWEEN bdate AND ldate
    AND av.subjectid >= '4'
    AND (
      departids = ''
      OR av.departid::text = ANY(string_to_array(departids, ','))
    )
  GROUP BY av.subjectid, asub.dc;

  SELECT
    COALESCE(SUM(CASE WHEN subjectid BETWEEN '4000000' AND '4999999' THEN subamount * CASE WHEN dc = 2 THEN 1 ELSE -1 END ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN subjectid BETWEEN '6000000' AND '6999999' THEN subamount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN subjectid BETWEEN '7100000' AND '7199999' THEN subamount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN subjectid BETWEEN '7300000' AND '7399999' THEN subamount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN subjectid BETWEEN '8100000' AND '8199999' THEN subamount ELSE 0 END), 0)
  INTO "營業收入合計", "營業費用合計", "營業外收入小計", "營業外費用小計", "所得稅費用小計"
  FROM "accvoucherTmp";

  "營業成本" := COALESCE(func_取得營業成本(vYear), 0);
  "營業毛利" := "營業收入合計" - "營業成本";
  "營業淨利" := "營業毛利" - "營業費用合計";
  "營業外損益" := "營業外收入小計" - "營業外費用小計";
  "本期損益" := "營業淨利" + "營業外損益" - "所得稅費用小計";

  SELECT *
  FROM (
    VALUES
      ('營業收入', 0::numeric, "營業收入合計", "營業收入合計", 100::numeric, 1),
      ('營業成本', 0::numeric, "營業成本", "營業成本", COALESCE(ROUND("營業成本" / NULLIF("營業收入合計", 0) * 100, 2), 0), 1),
      ('營業毛利', 0::numeric, "營業毛利", "營業毛利", COALESCE(ROUND("營業毛利" / NULLIF("營業收入合計", 0) * 100, 2), 0), 1),
      ('營業費用', 0::numeric, "營業費用合計", "營業費用合計", COALESCE(ROUND("營業費用合計" / NULLIF("營業收入合計", 0) * 100, 2), 0), 1),
      ('營業淨利', 0::numeric, "營業淨利", "營業淨利", COALESCE(ROUND("營業淨利" / NULLIF("營業收入合計", 0) * 100, 2), 0), 1),
      ('營業外收入', 0::numeric, "營業外收入小計", "營業外收入小計", COALESCE(ROUND("營業外收入小計" / NULLIF("營業收入合計", 0) * 100, 2), 0), 1),
      ('營業外費用', 0::numeric, "營業外費用小計", "營業外費用小計", COALESCE(ROUND("營業外費用小計" / NULLIF("營業收入合計", 0) * 100, 2), 0), 1),
      ('營業外損益', 0::numeric, "營業外損益", "營業外損益", COALESCE(ROUND("營業外損益" / NULLIF("營業收入合計", 0) * 100, 2), 0), 1),
      ('所得稅費用', 0::numeric, "所得稅費用小計", "所得稅費用小計", COALESCE(ROUND("所得稅費用小計" / NULLIF("營業收入合計", 0) * 100, 2), 0), 1),
      ('本期損益', 0::numeric, "本期損益", "本期損益", COALESCE(ROUND("本期損益" / NULLIF("營業收入合計", 0) * 100, 2), 0), 1)
  ) AS summary("項目", "金額", "小計", "合計", "百分比", "標題");
END
$$`;

    case 'proc_產生存貨分類帳':
      return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(prodno text, vbdate date, vldate date, vwareid varchar(100))
LANGUAGE plpgsql
AS $$
DECLARE
  vyear integer := EXTRACT(YEAR FROM vBdate);
  bdate date := make_date(EXTRACT(YEAR FROM vBdate)::integer, 1, 1);
  ldate date := COALESCE(vLdate, make_date(EXTRACT(YEAR FROM vBdate)::integer, 12, 31));
  ware_filter varchar(100) := COALESCE(NULLIF(vWareid, ''), '%');
BEGIN
  DROP TABLE IF EXISTS "inventoryTmp";
  CREATE TEMPORARY TABLE "inventoryTmp" AS
  WITH selected_products AS (
    SELECT productid
    FROM comproduct
    WHERE prodno = '%'
       OR productid::text = ANY(string_to_array(prodno, ','))
  ),
  begin_rows AS (
    SELECT
      sp.productid AS "存貨代碼",
      vBdate AS "日期",
      0 AS flag,
      COALESCE(cb.wareid, CASE WHEN ware_filter = '%' THEN 'A' ELSE ware_filter END) AS wareid,
      '上期結轉'::text AS "單號",
      ''::text AS "摘要",
      COALESCE(cb.beginmount, 0)::numeric AS "進貨數量",
      COALESCE(cb.beginmoney, 0)::numeric AS "進貨成本",
      0::numeric AS "銷貨數量",
      0::numeric AS "銷貨金額",
      0::numeric AS "銷貨成本",
      0::numeric AS "銷貨毛利",
      0::numeric AS "毛利率",
      '0'::text AS "客戶代碼",
      '0'::text AS "業務代碼",
      ''::text AS "訂單編號",
      ''::text AS "傳票編號",
      ''::text AS "發票號碼",
      '0'::text AS "製單",
      NULL::date AS "發票日期",
      0::numeric AS "運費",
      0::numeric AS "加工費",
      COALESCE(cb.autoinc_id, 0)::bigint AS autoinc_id,
      0::bigint AS sub_autoinc_id
    FROM selected_products AS sp
    LEFT JOIN comprodbegin AS cb
      ON cb.productid = sp.productid
     AND cb."year" = vYear
     AND cb.wareid LIKE ware_filter
  ),
  tx_rows AS (
    SELECT
      sub.productid AS "存貨代碼",
      main.billdate AS "日期",
      main.flag,
      main.wareid,
      main.billno AS "單號",
      CASE
        WHEN sub.flag = 2 AND sub.quantity > 0 THEN CONCAT('扣寄庫數量', sub.quantity, ' ', COALESCE(sub.memo, ''))
        ELSE COALESCE(sub.memo, '')
      END AS "摘要",
      (
        sub.quantity
        * CASE WHEN main.flag IN (1, 3, 4, 6) THEN 1 ELSE 0 END
        * CASE WHEN main.flag = 4 THEN -1 ELSE 1 END
        * CASE WHEN sub.flag = 2 THEN 0 ELSE 1 END
      )::numeric AS "進貨數量",
      (
        sub.subamount
        * CASE WHEN main.flag IN (1, 3, 4, 6) THEN 1 ELSE 0 END
        * CASE WHEN main.flag = 4 THEN -1 ELSE 1 END
      )::numeric AS "進貨成本",
      (
        sub.quantity
        * CASE WHEN main.flag IN (2, 5) THEN 1 ELSE 0 END
        * CASE WHEN main.flag = 2 THEN -1 ELSE 1 END
        * CASE WHEN sub.flag = 2 THEN 0 ELSE 1 END
      )::numeric AS "銷貨數量",
      (
        sub.subamount
        * CASE WHEN main.flag IN (2, 5) THEN 1 ELSE 0 END
        * CASE WHEN main.flag = 2 THEN -1 ELSE 1 END
      )::numeric AS "銷貨金額",
      (
        sub.cost
        * CASE WHEN main.flag IN (2, 5) AND main.custid <> '0' AND main.personid <> '0' THEN 1 ELSE 0 END
        * CASE WHEN main.flag = 2 THEN -1 ELSE 1 END
        * CASE WHEN sub.flag = 2 THEN 0 ELSE 1 END
      )::numeric AS "銷貨成本",
      (
        sub.profit
        * CASE WHEN main.flag IN (2, 5) AND main.custid <> '0' AND main.personid <> '0' THEN 1 ELSE 0 END
        * CASE WHEN main.flag = 2 THEN -1 ELSE 1 END
        * CASE WHEN sub.flag = 2 THEN 0 ELSE 1 END
      )::numeric AS "銷貨毛利",
      (
        CASE
          WHEN COALESCE(sub.subamount, 0) = 0 THEN 0
          ELSE sub.profit / NULLIF(sub.subamount, 0) * 100
        END
        * CASE WHEN main.flag IN (2, 5) AND main.custid <> '0' AND main.personid <> '0' THEN 1 ELSE 0 END
        * CASE WHEN main.flag = 2 THEN -1 ELSE 1 END
        * CASE WHEN sub.flag = 2 THEN 0 ELSE 1 END
      )::numeric AS "毛利率",
      main.custid::text AS "客戶代碼",
      main.personid::text AS "業務代碼",
      COALESCE(sub.sourcebillno, '')::text AS "訂單編號",
      COALESCE(main.voucherno, '')::text AS "傳票編號",
      COALESCE(main.invoiceno, '')::text AS "發票號碼",
      COALESCE(main.keyiner, '0')::text AS "製單",
      main.invoicedate AS "發票日期",
      COALESCE(main.shipping_cost, 0)::numeric AS "運費",
      COALESCE(main.processing_charges, 0)::numeric AS "加工費",
      COALESCE(main.autoinc_id, 0)::bigint AS autoinc_id,
      COALESCE(sub.autoinc_id, 0)::bigint AS sub_autoinc_id
    FROM inventorymain AS main
    JOIN inventorysub AS sub ON sub.billno = main.billno
    LEFT JOIN comcustomer AS cust ON cust.custid = main.custid
    WHERE main.billdate BETWEEN bdate AND ldate
      AND (prodno = '%' OR sub.productid::text = ANY(string_to_array(prodno, ',')))
      AND main.tax_type <> 7
      AND main.wareid LIKE ware_filter
      AND (
        cust.viewid IS NULL
        OR func_getloginer() ~ cust.viewid
      )
  )
  SELECT
    base."存貨代碼",
    base."日期",
    base.flag,
    base.wareid,
    base."單號",
    base."摘要",
    base."進貨數量",
    base."進貨成本",
    base."銷貨數量",
    base."銷貨金額",
    base."銷貨成本",
    base."銷貨毛利",
    base."毛利率",
    base."客戶代碼",
    COALESCE(cust.cname, '') AS "客戶名稱",
    base."業務代碼",
    COALESCE(pers.cname, '') AS "業務名稱",
    base."訂單編號",
    base."傳票編號",
    base."發票號碼",
    COALESCE(keyiner.cname, '') AS "製單",
    base."發票日期",
    base."運費",
    base."加工費",
    base.autoinc_id,
    base.sub_autoinc_id,
    prod.cname AS "存貨品名",
    prod.brand AS "廠牌",
    prod.classid AS "類別",
    cls.cname AS "類別名稱",
    COALESCE(prod."台幣銷售牌價", 0)::numeric AS "牌價",
    COALESCE(prod."台幣銷售折數", 0)::numeric AS "折數",
    prod.calcunit AS "單位"
  FROM (
    SELECT * FROM begin_rows
    UNION ALL
    SELECT * FROM tx_rows
  ) AS base
  JOIN comproduct AS prod ON prod.productid = base."存貨代碼"
  LEFT JOIN comprodclass AS cls ON cls.classid = prod.classid
  LEFT JOIN comcustomer AS cust ON cust.custid = base."客戶代碼"
  LEFT JOIN comperson AS pers ON pers.personid = base."業務代碼"
  LEFT JOIN comperson AS keyiner ON keyiner.personid = base."製單"
  ORDER BY base."存貨代碼", base."日期", base.autoinc_id, base.sub_autoinc_id;

  DROP TABLE IF EXISTS "存貨分類帳";
  CREATE TEMPORARY TABLE "存貨分類帳" AS
  WITH typed AS (
    SELECT
      "存貨代碼",
      "日期",
      CASE flag
        WHEN 0 THEN '0.期初'
        WHEN 1 THEN '1.進貨'
        WHEN 2 THEN '2.退回'
        WHEN 3 THEN '3.調整'
        WHEN 4 THEN '4.退出'
        WHEN 5 THEN '5.銷貨'
        WHEN 6 THEN '6.盤點'
        ELSE CONCAT(flag::text, '.其他')
      END AS "註記",
      wareid AS "倉別",
      "單號",
      "摘要",
      "進貨數量",
      "進貨成本",
      CASE WHEN "進貨數量" = 0 THEN 0 ELSE ROUND("進貨成本" / NULLIF("進貨數量", 0), 4) END AS "進貨單價",
      "銷貨數量",
      "銷貨金額",
      "銷貨成本",
      "銷貨毛利",
      "毛利率",
      SUM("進貨數量" - "銷貨數量") OVER w AS "結存數量",
      SUM("進貨成本" - "銷貨成本") OVER w AS "結存成本",
      "客戶代碼",
      "客戶名稱",
      "業務代碼",
      "業務名稱",
      "訂單編號",
      "傳票編號",
      "發票號碼",
      "製單",
      "發票日期",
      "運費",
      "加工費",
      CONCAT(autoinc_id, ',', sub_autoinc_id) AS autoinc_id,
      sub_autoinc_id,
      "存貨品名",
      "廠牌",
      "類別",
      "類別名稱",
      "牌價",
      "折數",
      "單位"
    FROM "inventoryTmp"
    WINDOW w AS (
      PARTITION BY "存貨代碼", wareid
      ORDER BY "日期", autoinc_id, sub_autoinc_id
      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    )
  )
  SELECT
    "存貨代碼",
    "日期",
    "註記",
    "倉別",
    "單號",
    "摘要",
    "進貨數量",
    "進貨成本",
    "進貨單價",
    "銷貨數量",
    "銷貨金額",
    "銷貨成本",
    "銷貨毛利",
    "毛利率",
    "結存數量",
    "結存成本",
    CASE WHEN "結存數量" = 0 THEN 0 ELSE ROUND("結存成本" / NULLIF("結存數量", 0), 4) END AS "單位成本",
    "客戶代碼",
    "客戶名稱",
    "業務代碼",
    "業務名稱",
    "訂單編號",
    "傳票編號",
    "發票號碼",
    "製單",
    "發票日期",
    "運費",
    "加工費",
    autoinc_id,
    sub_autoinc_id,
    "存貨品名",
    "廠牌",
    "類別",
    "類別名稱",
    "牌價",
    "折數",
    "單位",
    vBdate AS "帳冊日期"
  FROM typed;
END
$$`;

    case 'proc_組合結構':
      return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(vclassid varchar(100), vkeyword varchar(100))
LANGUAGE plpgsql
AS $$
DECLARE
  rec record;
  root_id integer;
BEGIN
  DELETE FROM assembly_nested
  WHERE keyiner = func_getloginer();

  FOR rec IN
    SELECT
      assembly.motherid,
      max(assembly.memo) AS memo
    FROM assembly
    JOIN comproduct ON comproduct.productid = assembly.motherid
    WHERE comproduct.classid LIKE vClassid
      AND (
        comproduct.productid ~ vKeyWord
        OR comproduct.cname ~ vKeyWord
      )
    GROUP BY assembly.motherid
    ORDER BY assembly.motherid
  LOOP
    INSERT INTO assembly_nested ("childerid", "memo", keyiner)
    VALUES (rec.motherid, rec.memo, func_getloginer())
    RETURNING autoinc_id INTO root_id;

    INSERT INTO assembly_nested ("motherid", "childerid", "unitamount", "memo", "parent_id", "source_id", keyiner)
    SELECT
      rec.motherid,
      assembly.childerid,
      assembly.unitamount,
      assembly.memo,
      root_id,
      assembly.autoinc_id,
      func_getloginer()
    FROM assembly
    WHERE assembly.motherid = rec.motherid
    ORDER BY assembly.childerid;
  END LOOP;
END
$$`;

    case 'proc_貢獻排行榜':
      return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(bdate date, ldate date, saleprofitofeverymonth integer, vreportname varchar(20))
LANGUAGE plpgsql
AS $$
DECLARE
  vpartners varchar(1024) := func_讀取組員('');
  productids text;
  trademonth integer := GREATEST(1, ROUND(EXTRACT(DAY FROM (lDate - bDate)) / 30.0)::integer);
  upmoney numeric := GREATEST(0, saleProfitOfEveryMonth) * trademonth;
BEGIN
  IF vReportName IN ('客戶', '業務', '商品', '商品類別', '群組', '業績', '業績總表', '業績統計表', '業代銷售毛損', '類別統計', '廠牌統計', '月份', '商品類別分組排名', '商品廠牌') THEN
    productids := func_取得當年度已使用之代碼('comproduct', bDate, lDate);
    CALL proc_產生存貨分類帳(productids, bDate, lDate, '%');

    DELETE FROM "存貨分類帳"
    WHERE ("銷貨金額" = 0 AND "銷貨毛利" = 0)
       OR "單號" = '承前頁'
       OR NOT (
         CASE
           WHEN vPartners = '' THEN true
           ELSE "業務代碼"::text = ANY(string_to_array(vPartners, ','))
         END
       );
  END IF;

  CASE vReportName
    WHEN '客戶' THEN
      SELECT
        "客戶代碼" AS "代碼",
        max("客戶名稱") AS "名稱",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("銷貨毛利") AS "銷貨毛利",
        COUNT(*) AS "交易筆數"
      FROM "存貨分類帳"
      GROUP BY "客戶代碼"
      HAVING SUM("銷貨毛利") >= upMoney
      ORDER BY "銷貨毛利" DESC;

    WHEN '業務' THEN
      SELECT
        "業務代碼" AS "代碼",
        max("業務名稱") AS "名稱",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("銷貨毛利") AS "銷貨毛利",
        COUNT(*) AS "交易筆數"
      FROM "存貨分類帳"
      GROUP BY "業務代碼"
      HAVING SUM("銷貨毛利") >= upMoney
      ORDER BY "銷貨毛利" DESC;

    WHEN '商品' THEN
      SELECT
        "存貨代碼" AS "代碼",
        max("存貨品名") AS "名稱",
        SUM("銷貨數量") AS "銷貨數量",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("銷貨毛利") AS "銷貨毛利",
        COUNT(*) AS "交易筆數"
      FROM "存貨分類帳"
      GROUP BY "存貨代碼"
      HAVING SUM("銷貨毛利") >= upMoney
      ORDER BY "銷貨毛利" DESC;

    WHEN '商品類別' THEN
      SELECT
        "類別" AS "代碼",
        max("類別名稱") AS "名稱",
        SUM("銷貨數量") AS "銷貨數量",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("銷貨毛利") AS "銷貨毛利",
        COUNT(*) AS "交易筆數"
      FROM "存貨分類帳"
      GROUP BY "類別"
      HAVING SUM("銷貨毛利") >= upMoney
      ORDER BY "銷貨毛利" DESC;

    WHEN '群組' THEN
      SELECT
        cust."所屬群組" AS "代碼",
        string_agg(DISTINCT ledger."客戶名稱"::text, ',') AS "名稱",
        SUM(ledger."銷貨金額") AS "銷貨金額",
        SUM(ledger."銷貨毛利") AS "銷貨毛利",
        COUNT(*) AS "交易筆數"
      FROM "存貨分類帳" AS ledger
      JOIN comcustomer AS cust ON cust.custid = ledger."客戶代碼"
      WHERE cust."所屬群組" <> ''
      GROUP BY cust."所屬群組"
      HAVING SUM(ledger."銷貨毛利") >= upMoney
      ORDER BY "銷貨毛利" DESC;

    WHEN '業績' THEN
      SELECT
        "業務名稱" AS "業務員",
        "客戶代碼" AS "代碼",
        max("客戶名稱") AS "名稱",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("銷貨毛利") AS "銷貨毛利"
      FROM "存貨分類帳"
      GROUP BY "業務名稱", "客戶代碼"
      HAVING SUM("銷貨毛利") >= upMoney
      ORDER BY "業務員", "銷貨毛利" DESC;

    WHEN '業績總表' THEN
      SELECT
        "業務名稱" AS "業務員",
        "客戶代碼" AS "代碼",
        max("客戶名稱") AS "名稱",
        SUM(CASE WHEN "銷貨金額" > 0 THEN "銷貨金額" ELSE 0 END) AS "銷貨",
        -SUM(CASE WHEN "銷貨金額" < 0 THEN "銷貨金額" ELSE 0 END) AS "退回",
        SUM("銷貨金額") AS "實銷",
        SUM("銷貨成本") AS "成本",
        SUM("銷貨毛利") AS "毛利"
      FROM "存貨分類帳"
      GROUP BY "業務名稱", "客戶代碼"
      ORDER BY "業務員", "毛利" DESC;

    WHEN '業績統計表' THEN
      SELECT
        "業務名稱" AS "業務員",
        "客戶代碼" AS "代碼",
        max("客戶名稱") AS "名稱",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("銷貨毛利") AS "銷貨毛利"
      FROM "存貨分類帳"
      GROUP BY "業務名稱", "客戶代碼"
      ORDER BY "業務員", "銷貨毛利" DESC;

    WHEN '業代銷售毛損' THEN
      SELECT
        "業務名稱",
        "客戶名稱",
        "日期",
        "單號",
        "存貨品名" AS "品名",
        "廠牌",
        "銷貨數量",
        CASE WHEN "銷貨數量" = 0 THEN 0 ELSE ROUND("銷貨金額" / NULLIF("銷貨數量", 0), 2) END AS "銷售單價",
        "銷貨金額",
        "銷貨成本",
        "銷貨毛利",
        CASE WHEN "銷貨金額" = 0 THEN 0 ELSE ROUND("銷貨毛利" / NULLIF("銷貨金額", 0), 4) END AS "毛利率"
      FROM "存貨分類帳"
      WHERE "註記" = '5.銷貨'
        AND "銷貨毛利" < 0
      ORDER BY "業務代碼", "銷貨毛利";

    WHEN '類別統計' THEN
      SELECT
        CONCAT("類別", '.', max("類別名稱")) AS "類別",
        SUM("銷貨數量") AS "銷貨數量",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("進貨數量") AS "進貨數量",
        SUM("進貨成本") AS "進貨金額",
        SUM("銷貨成本") AS "銷貨成本",
        SUM("銷貨毛利") AS "銷貨毛利"
      FROM "存貨分類帳"
      GROUP BY "類別"
      ORDER BY "類別";

    WHEN '廠牌統計' THEN
      SELECT
        "廠牌",
        SUM("銷貨數量") AS "銷貨數量",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("進貨數量") AS "進貨數量",
        SUM("進貨成本") AS "進貨金額",
        SUM("銷貨成本") AS "銷貨成本",
        SUM("銷貨毛利") AS "銷貨毛利"
      FROM "存貨分類帳"
      GROUP BY "廠牌"
      ORDER BY "廠牌";

    WHEN '商品類別分組排名' THEN
      SELECT
        "類別" AS "類別代碼",
        max("類別名稱") AS "名稱",
        "存貨代碼",
        max("存貨品名") AS "存貨品名",
        SUM("銷貨數量") AS "銷貨數量",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("銷貨毛利") AS "銷貨毛利"
      FROM "存貨分類帳"
      GROUP BY "類別", "存貨代碼"
      HAVING SUM("銷貨毛利") >= upMoney
      ORDER BY "類別代碼", "銷貨毛利" DESC;

    WHEN '月份' THEN
      SELECT
        to_char("日期", 'YYYY-MM') AS "營業月份",
        SUM("銷貨金額") AS "銷貨金額",
        SUM("銷貨毛利") AS "銷貨毛利"
      FROM "存貨分類帳"
      GROUP BY to_char("日期", 'YYYY-MM')
      ORDER BY "營業月份";

    WHEN '廠商' THEN
      SELECT
        main.custid AS "代碼",
        max(cust.sname) AS "名稱",
        SUM(CASE WHEN main.flag = 1 THEN sub.subamount ELSE 0 END) AS "進貨金額",
        SUM(CASE WHEN main.flag = 4 THEN sub.subamount ELSE 0 END) AS "退出金額",
        SUM(CASE WHEN main.flag = 1 THEN sub.subamount ELSE 0 END) - SUM(CASE WHEN main.flag = 4 THEN sub.subamount ELSE 0 END) AS "進貨淨額"
      FROM inventorymain AS main
      JOIN inventorysub AS sub ON sub.billno = main.billno
      JOIN comcustomer AS cust ON cust.custid = main.custid
      WHERE main.flag IN (1, 4)
        AND main.billdate BETWEEN bDate AND lDate
        AND (
          vPartners = ''
          OR cust.personid::text = ANY(string_to_array(vPartners, ','))
        )
      GROUP BY main.custid
      HAVING SUM(CASE WHEN main.flag = 1 THEN sub.subamount ELSE 0 END) - SUM(CASE WHEN main.flag = 4 THEN sub.subamount ELSE 0 END) > upMoney
      ORDER BY "進貨淨額" DESC;

    WHEN '未交易客戶' THEN
      SELECT
        cust.custid AS "代碼",
        cust.sname AS "名稱",
        left(func_取得連絡人(cust.custid, '%'), 254) AS "連絡人",
        cust.tel AS "連絡電話",
        COALESCE(pers.cname, '') AS "業務",
        func_客戶最後交易日期(cust.custid, lDate) AS "最後交易日"
      FROM comcustomer AS cust
      LEFT JOIN comperson AS pers ON pers.personid = cust.personid
      WHERE cust.custid <> '0'
        AND cust.classid::text = ANY(string_to_array('001,041,082', ','))
        AND NOT EXISTS (
          SELECT 1
          FROM inventorymain
          WHERE inventorymain.custid = cust.custid
            AND inventorymain.flag = 5
            AND inventorymain.billdate BETWEEN bDate AND lDate
        )
      ORDER BY cust.personid, "最後交易日" DESC, cust.custid;

    WHEN '未交易商品' THEN
      SELECT
        CASE WHEN prod.brand = '0' THEN '' ELSE COALESCE(prod.brand, '') END AS "廠牌",
        prod.productid AS "代碼",
        prod.cname AS "名稱",
        func_商品最後交易日期(prod.productid, lDate) AS "最後交易日"
      FROM comproduct AS prod
      WHERE NOT EXISTS (
        SELECT 1
        FROM inventorymain AS main
        JOIN inventorysub AS sub ON sub.billno = main.billno
        WHERE sub.productid = prod.productid
          AND main.flag = 5
          AND main.billdate BETWEEN bDate AND lDate
      )
      ORDER BY 1, 2;

    WHEN '已報價未成交' THEN
      SELECT
        COALESCE(pers.cname, '') AS "業務",
        ordermain.custid AS "客戶代碼",
        max(cust.sname) AS "客戶名稱",
        max(ordermain.billdate) AS "最新報價日",
        string_agg(DISTINCT ordermain.billno::text, '<br>' ORDER BY ordermain.billno DESC) AS "報價單號"
      FROM ordermain
      JOIN comcustomer AS cust ON cust.custid = ordermain.custid
      LEFT JOIN comperson AS pers ON pers.personid = cust.personid
      WHERE ordermain.billno LIKE 'QU%'
        AND ordermain.billdate BETWEEN bDate AND lDate
        AND NOT EXISTS (
          SELECT 1
          FROM inventorymain
          WHERE inventorymain.custid = ordermain.custid
            AND inventorymain.flag = 5
            AND inventorymain.billdate >= bDate
        )
      GROUP BY COALESCE(pers.cname, ''), ordermain.custid
      ORDER BY "業務", "最新報價日" DESC;

    WHEN '銷貨退回' THEN
      SELECT
        pers.cname AS "業務員",
        main.custid AS "代碼",
        cust.sname AS "名稱",
        SUM(CASE WHEN main.flag = 5 THEN main.totalamount ELSE 0 END) AS "銷貨金額",
        SUM(CASE WHEN main.flag = 2 THEN main.totalamount ELSE 0 END) AS "銷貨退回",
        COALESCE(
          ROUND(
            SUM(CASE WHEN main.flag = 2 THEN main.totalamount ELSE 0 END)
            / NULLIF(SUM(CASE WHEN main.flag = 5 THEN main.totalamount ELSE 0 END), 0)
            * 100,
            2
          ),
          0
        ) AS "退回率"
      FROM inventorymain AS main
      JOIN comcustomer AS cust ON cust.custid = main.custid
      JOIN comperson AS pers ON pers.personid = cust.personid
      WHERE main.tax_type <> 7
        AND main.flag IN (2, 5)
        AND main.billdate BETWEEN bDate AND lDate
        AND (
          vPartners = ''
          OR pers.personid::text = ANY(string_to_array(vPartners, ','))
        )
      GROUP BY pers.cname, main.custid, cust.sname
      HAVING SUM(CASE WHEN main.flag = 2 THEN main.totalamount ELSE 0 END) <> 0
      ORDER BY pers.cname, main.custid;

    ELSE
      SELECT *
      FROM "存貨分類帳"
      ORDER BY "日期", "存貨代碼", autoinc_id
      LIMIT 500;
  END CASE;

  IF to_regclass('"存貨分類帳"') IS NOT NULL THEN
    DROP TABLE IF EXISTS "存貨分類帳";
  END IF;
END
$$`;

    default:
      return null;
  }
}

function applyRoutineSpecificFixes(routine, body) {
  if (
    routine.routineName === 'proc_轉切折舊傳票'
    || routine.routineName === 'proc_export_csv'
    || routine.routineName.startsWith('proc_營業稅_媒體製作_')
  ) {
    body = body.replaceAll(
      /\b(query|psql)\s*:=\s*"([\s\S]*?)";/gu,
      (_match, variableName, value) => `${variableName} := $migsql$${value}$migsql$;`
    );
  }

  if (routine.routineName === 'proc_export_csv') {
    body = body
      .replaceAll(
        /vHeaderSQL := CONCAT\(vHeaderSQL, ',', '",", '\),\s*vDataSQL = CONCAT\(vDataSQL, ',', '",", '\)\s*;/gu,
        `vHeaderSQL := CONCAT(vHeaderSQL, ',', '",", ');
vDataSQL := CONCAT(vDataSQL, ',', '",", ');`
      )
      .replaceAll(/\bvDataSQL\s*=/gu, 'vDataSQL :=');
  }

  if (routine.routineName === 'proc_指定列印') {
    body = body.replaceAll('COALESCE(stkinvomain.flag,1)', 'COALESCE(main.flag,1)');
  }

  if (routine.routineName === 'proc_電子發票轉出貨單') {
    return body
      .replaceAll('""AA對方單號""', '"AA對方單號"')
      .replaceAll(/(?<!")AA對方單號(?!")/gu, '"AA對方單號"')
      .replaceAll(',對方單號)', ',"對方單號")')
      .replaceAll(
        /select billno into newBillno From inventorymain where einvoice_id=AAautoinc_id limit 1;\s*WITH __target AS \(SELECT ctid FROM einvoice WHERE autoinc_id=AAautoinc_id;/gu,
        'select billno into newBillno From inventorymain where einvoice_id=AAautoinc_id limit 1;\nupdate einvoice set billno=newBillno where autoinc_id=AAautoinc_id;'
      )
      .replaceAll(
        /select billno into newBillno From inventorymain where einvoice_id=AAautoinc_id LIMIT 1\) UPDATE einvoice SET billno=newBillno WHERE ctid IN \(SELECT ctid FROM __target\);\s*update einvoice set billno=newBillno where autoinc_id=AAautoinc_id;/gu,
        'select billno into newBillno From inventorymain where einvoice_id=AAautoinc_id limit 1;\nupdate einvoice set billno=newBillno where autoinc_id=AAautoinc_id;'
      );
  }

  return body;
}

export function convertMariaDbRoutineDefinition(routine, sourceDatabase, targetSchema) {
  const overriddenDefinition = buildRoutineOverride(routine, targetSchema);

  if (overriddenDefinition) {
    return overriddenDefinition;
  }

  const parameters = buildParameters(routine);
  const body = applyRoutineSpecificFixes(
    routine,
    normalizeRoutineBody(routine, sourceDatabase, targetSchema)
  );
  const dataAccess = String(routine.sqlDataAccess ?? '').toUpperCase();
  const volatility = routine.isDeterministic === 'YES' && dataAccess === 'NO SQL' ? 'IMMUTABLE' : 'VOLATILE';

  if (routine.routineType === 'FUNCTION') {
    return `CREATE OR REPLACE FUNCTION ${qualifiedName(targetSchema, routine.routineName)}(${parameters})
RETURNS ${mapRoutineType(routine)}
LANGUAGE plpgsql
${volatility}
AS $$
${body}
$$`;
  }

  return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(${parameters})
LANGUAGE plpgsql
AS $$
${body}
$$`;
}

function buildRoutineStubDefinition(routine, targetSchema) {
  const parameters = buildParameters(routine);

  if (routine.routineType === 'FUNCTION') {
    return `CREATE OR REPLACE FUNCTION ${qualifiedName(targetSchema, routine.routineName)}(${parameters})
RETURNS ${mapRoutineType(routine)}
LANGUAGE plpgsql
VOLATILE
AS $$
BEGIN
  RETURN NULL;
END
$$`;
  }

  return `CREATE OR REPLACE PROCEDURE ${qualifiedName(targetSchema, routine.routineName)}(${parameters})
LANGUAGE plpgsql
AS $$
BEGIN
  NULL;
END
$$`;
}

export async function migrateRoutineStubs({ mariaDbPool, postgresPool, config, logger }) {
  const database = config.mariadb.database;
  const schema = config.migration.postgresSchema;

  logger.info(
    {
      schema,
      selectedRoutines: config.migration.tables,
      dryRun: config.migration.dryRun
    },
    'Starting routine stub migration'
  );

  try {
    const routines = await listRoutines(mariaDbPool, database, config.migration.tables);

    if (routines.length === 0) {
      logger.warn('No routines matched migration settings');
      return;
    }

    if (config.migration.createSchema && !config.migration.dryRun) {
      await ensureSchema(postgresPool, schema);
    }

    let stubbed = 0;
    let skipped = 0;

    for (const routine of routines) {
      const stubDefinition = buildRoutineStubDefinition(routine, schema);
      const routineLogger = logger.child({
        routineName: routine.routineName,
        routineType: routine.routineType
      });

      if (config.migration.dryRun) {
        routineLogger.info({ stubDefinition }, 'Dry run: routine stub inspected');
        continue;
      }

      try {
        await createMigratedRoutine(postgresPool, schema, routine.routineName, stubDefinition);
        await applyRoutineComment(postgresPool, schema, routine);
        stubbed += 1;
        routineLogger.info('Routine stub created');
      } catch (error) {
        skipped += 1;
        routineLogger.warn({ error: error.message }, 'Routine stub skipped');
      }
    }

    logger.info({ routines: routines.length, stubbed, skipped }, 'Routine stub migration completed');
  } finally {
    await mariaDbPool.end();
    await postgresPool.end();
  }
}

export async function migrateRoutines({ mariaDbPool, postgresPool, config, logger }) {
  const database = config.mariadb.database;
  const schema = config.migration.postgresSchema;
  const errorLogFile = logFileName(database);

  logger.info(
    {
      schema,
      selectedRoutines: config.migration.tables,
      dryRun: config.migration.dryRun,
      errorLogFile
    },
    'Starting routine migration'
  );

  try {
    const routines = await listRoutines(mariaDbPool, database, config.migration.tables);

    if (routines.length === 0) {
      logger.warn('No routines matched migration settings');
      return;
    }

    if (config.migration.createSchema && !config.migration.dryRun) {
      await ensureSchema(postgresPool, schema);
    }

    let created = 0;
    let stubbed = 0;
    let skipped = 0;

    for (const routine of routines) {
      let routineDefinition = null;
      const routineLogger = logger.child({
        routineName: routine.routineName,
        routineType: routine.routineType
      });

      try {
        routineDefinition = convertMariaDbRoutineDefinition(routine, database, schema);

        if (config.migration.dryRun) {
          routineLogger.info({ routineDefinition }, 'Dry run: routine inspected');
          continue;
        }

        await createMigratedRoutine(postgresPool, schema, routine.routineName, routineDefinition);
        await applyRoutineComment(postgresPool, schema, routine);

        created += 1;
        routineLogger.info('Routine migration completed');
      } catch (error) {
        const stubDefinition = buildRoutineStubDefinition(routine, schema);

        if (config.migration.dryRun) {
          routineLogger.warn(
            { error: error.message, stubDefinition },
            'Dry run: routine conversion failed; stub would be created'
          );
          continue;
        }

        const logEntry = {
          timestamp: new Date().toISOString(),
          database,
          schema,
          routineName: routine.routineName,
          routineType: routine.routineType,
          error: error.message,
          routineDefinition,
          stubDefinition
        };

        try {
          await createMigratedRoutine(postgresPool, schema, routine.routineName, stubDefinition);
          await applyRoutineComment(postgresPool, schema, routine);

          stubbed += 1;
          await appendErrorLog(errorLogFile, { ...logEntry, stubCreated: true });
          routineLogger.warn(
            { error: error.message, errorLogFile },
            'Routine migration failed; stub created'
          );
        } catch (stubError) {
          skipped += 1;
          await appendErrorLog(errorLogFile, {
            ...logEntry,
            stubCreated: false,
            stubError: stubError.message
          });
          routineLogger.warn(
            { error: error.message, stubError: stubError.message, errorLogFile },
            'Routine migration skipped'
          );
        }
      }
    }

    logger.info(
      { routines: routines.length, created, stubbed, skipped, errorLogFile },
      'Routine migration completed'
    );

    await applyPostgresGrants({ postgresPool, config, logger });
  } finally {
    await mariaDbPool.end();
    await postgresPool.end();
  }
}
