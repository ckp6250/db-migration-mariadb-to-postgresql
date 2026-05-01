export async function listBaseTables(pool, database, selectedTables = []) {
  const rows = await listBaseTableMetadata(pool, database, selectedTables);

  return rows.map((row) => row.tableName);
}

export async function listBaseTableMetadata(pool, database, selectedTables = []) {
  const selected = new Set(selectedTables);
  const params = [database];
  let tableFilter = '';

  if (selected.size > 0) {
    tableFilter = ` AND TABLE_NAME IN (${selectedTables.map(() => '?').join(', ')})`;
    params.push(...selectedTables);
  }

  const rows = await pool.query(
    `
      SELECT
        TABLE_NAME AS tableName,
        TABLE_COMMENT AS tableComment
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = ?
        AND TABLE_TYPE = 'BASE TABLE'
        ${tableFilter}
      ORDER BY TABLE_NAME
    `,
    params
  );

  return rows;
}

export async function getTableComment(pool, database, tableName) {
  const rows = await pool.query(
    `
      SELECT TABLE_COMMENT AS tableComment
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
        AND TABLE_TYPE = 'BASE TABLE'
      LIMIT 1
    `,
    [database, tableName]
  );

  return rows[0]?.tableComment ?? null;
}

export async function listViews(pool, database, selectedViews = []) {
  const selected = new Set(selectedViews);
  const params = [database];
  let viewFilter = '';

  if (selected.size > 0) {
    viewFilter = ` AND TABLE_NAME IN (${selectedViews.map(() => '?').join(', ')})`;
    params.push(...selectedViews);
  }

  return pool.query(
    `
      SELECT
        TABLE_NAME AS viewName,
        VIEW_DEFINITION AS viewDefinition
      FROM INFORMATION_SCHEMA.VIEWS
      WHERE TABLE_SCHEMA = ?
        ${viewFilter}
      ORDER BY TABLE_NAME
    `,
    params
  );
}

export async function listRoutines(pool, database, selectedRoutines = []) {
  const selected = new Set(selectedRoutines);
  const params = [database];
  let routineFilter = '';

  if (selected.size > 0) {
    routineFilter = ` AND ROUTINE_NAME IN (${selectedRoutines.map(() => '?').join(', ')})`;
    params.push(...selectedRoutines);
  }

  const routines = await pool.query(
    `
      SELECT
        ROUTINE_NAME AS routineName,
        ROUTINE_TYPE AS routineType,
        DATA_TYPE AS dataType,
        DTD_IDENTIFIER AS dtdIdentifier,
        ROUTINE_DEFINITION AS routineDefinition,
        ROUTINE_COMMENT AS routineComment,
        IS_DETERMINISTIC AS isDeterministic,
        SQL_DATA_ACCESS AS sqlDataAccess
      FROM INFORMATION_SCHEMA.ROUTINES
      WHERE ROUTINE_SCHEMA = ?
        ${routineFilter}
      ORDER BY ROUTINE_TYPE, ROUTINE_NAME
    `,
    params
  );

  if (routines.length === 0) {
    return [];
  }

  const routineNames = routines.map((routine) => routine.routineName);
  const parameters = await listRoutineParameters(pool, database, routineNames);
  const parametersByRoutine = new Map();

  for (const parameter of parameters) {
    if (!parametersByRoutine.has(parameter.routineName)) {
      parametersByRoutine.set(parameter.routineName, []);
    }

    parametersByRoutine.get(parameter.routineName).push(parameter);
  }

  return routines.map((routine) => ({
    ...routine,
    parameters: parametersByRoutine.get(routine.routineName) ?? []
  }));
}

export async function listTriggers(pool, database, selectedTriggers = []) {
  const selected = new Set(selectedTriggers);
  const params = [database];
  let triggerFilter = '';

  if (selected.size > 0) {
    triggerFilter = ` AND TRIGGER_NAME IN (${selectedTriggers.map(() => '?').join(', ')})`;
    params.push(...selectedTriggers);
  }

  return pool.query(
    `
      SELECT
        TRIGGER_NAME AS triggerName,
        EVENT_MANIPULATION AS eventManipulation,
        EVENT_OBJECT_TABLE AS tableName,
        ACTION_TIMING AS actionTiming,
        ACTION_STATEMENT AS actionStatement,
        ACTION_ORDER AS actionOrder
      FROM INFORMATION_SCHEMA.TRIGGERS
      WHERE TRIGGER_SCHEMA = ?
        ${triggerFilter}
      ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER, TRIGGER_NAME
    `,
    params
  );
}

async function listRoutineParameters(pool, database, routineNames) {
  const params = [database, ...routineNames];

  return pool.query(
    `
      SELECT
        SPECIFIC_NAME AS routineName,
        ORDINAL_POSITION AS ordinalPosition,
        PARAMETER_MODE AS parameterMode,
        PARAMETER_NAME AS parameterName,
        DATA_TYPE AS dataType,
        DTD_IDENTIFIER AS dtdIdentifier,
        CHARACTER_MAXIMUM_LENGTH AS characterMaximumLength,
        NUMERIC_PRECISION AS numericPrecision,
        NUMERIC_SCALE AS numericScale,
        DATETIME_PRECISION AS datetimePrecision
      FROM INFORMATION_SCHEMA.PARAMETERS
      WHERE SPECIFIC_SCHEMA = ?
        AND SPECIFIC_NAME IN (${routineNames.map(() => '?').join(', ')})
        AND PARAMETER_NAME IS NOT NULL
      ORDER BY SPECIFIC_NAME, ORDINAL_POSITION
    `,
    params
  );
}

export async function listColumns(pool, database, tableName) {
  return pool.query(
    `
      SELECT
        COLUMN_NAME AS columnName,
        ORDINAL_POSITION AS ordinalPosition,
        COLUMN_DEFAULT AS columnDefault,
        IS_NULLABLE AS isNullable,
        DATA_TYPE AS dataType,
        COLUMN_TYPE AS columnType,
        CHARACTER_MAXIMUM_LENGTH AS characterMaximumLength,
        NUMERIC_PRECISION AS numericPrecision,
        NUMERIC_SCALE AS numericScale,
        DATETIME_PRECISION AS datetimePrecision,
        COLUMN_KEY AS columnKey,
        EXTRA AS extra,
        GENERATION_EXPRESSION AS generationExpression,
        COLUMN_COMMENT AS columnComment
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
      ORDER BY ORDINAL_POSITION
    `,
    [database, tableName]
  );
}

export async function listPrimaryKeyColumns(pool, database, tableName) {
  const rows = await pool.query(
    `
      SELECT COLUMN_NAME AS columnName
      FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
        AND CONSTRAINT_NAME = 'PRIMARY'
      ORDER BY ORDINAL_POSITION
    `,
    [database, tableName]
  );

  return rows.map((row) => row.columnName);
}

export async function listIndexes(pool, database, tableName) {
  const rows = await pool.query(
    `
      SELECT
        INDEX_NAME AS indexName,
        NON_UNIQUE AS nonUnique,
        SEQ_IN_INDEX AS sequenceInIndex,
        COLUMN_NAME AS columnName,
        SUB_PART AS subPart,
        INDEX_TYPE AS indexType
      FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
        AND INDEX_NAME <> 'PRIMARY'
      ORDER BY INDEX_NAME, SEQ_IN_INDEX
    `,
    [database, tableName]
  );

  const indexesByName = new Map();

  for (const row of rows) {
      if (!indexesByName.has(row.indexName)) {
      indexesByName.set(row.indexName, {
        name: row.indexName,
        unique: Number(row.nonUnique) === 0,
        type: row.indexType,
        columns: []
      });
    }

    indexesByName.get(row.indexName).columns.push({
      name: row.columnName,
      subPart: row.subPart
    });
  }

  return [...indexesByName.values()];
}

export async function listForeignKeys(pool, database, tableNames = []) {
  const selectedTables = tableNames.filter(Boolean);
  const params = [database];
  let tableFilter = '';

  if (selectedTables.length > 0) {
    tableFilter = ` AND kcu.TABLE_NAME IN (${selectedTables.map(() => '?').join(', ')})`;
    params.push(...selectedTables);
  }

  const rows = await pool.query(
    `
      SELECT
        kcu.TABLE_NAME AS tableName,
        kcu.CONSTRAINT_NAME AS constraintName,
        kcu.ORDINAL_POSITION AS ordinalPosition,
        kcu.COLUMN_NAME AS columnName,
        kcu.REFERENCED_TABLE_NAME AS referencedTableName,
        kcu.REFERENCED_COLUMN_NAME AS referencedColumnName,
        rc.UPDATE_RULE AS updateRule,
        rc.DELETE_RULE AS deleteRule
      FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
      INNER JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc
        ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
       AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
       AND rc.TABLE_NAME = kcu.TABLE_NAME
      WHERE kcu.TABLE_SCHEMA = ?
        ${tableFilter}
        AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION
    `,
    params
  );

  const foreignKeysByName = new Map();

  for (const row of rows) {
    const key = `${row.tableName}.${row.constraintName}`;

    if (!foreignKeysByName.has(key)) {
      foreignKeysByName.set(key, {
        name: row.constraintName,
        tableName: row.tableName,
        referencedTableName: row.referencedTableName,
        updateRule: row.updateRule,
        deleteRule: row.deleteRule,
        columns: [],
        referencedColumns: []
      });
    }

    const foreignKey = foreignKeysByName.get(key);
    foreignKey.columns.push(row.columnName);
    foreignKey.referencedColumns.push(row.referencedColumnName);
  }

  return [...foreignKeysByName.values()];
}
