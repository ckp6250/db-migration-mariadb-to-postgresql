function hasUnsigned(column) {
  return /\bunsigned\b/i.test(column.columnType ?? '');
}

function mapsToBoolean(column) {
  return column.columnType === 'bit(1)';
}

function mapIntegerType(column) {
  const unsigned = hasUnsigned(column);

  switch (column.dataType) {
    case 'tinyint':
      return 'smallint';
    case 'smallint':
      return unsigned ? 'integer' : 'smallint';
    case 'mediumint':
    case 'int':
    case 'integer':
      return unsigned ? 'bigint' : 'integer';
    case 'bigint':
      return 'bigint';
    default:
      return null;
  }
}

function mapCharacterType(column) {
  switch (column.dataType) {
    case 'char':
    case 'varchar':
      return column.characterMaximumLength
        ? `${column.dataType}(${column.characterMaximumLength})`
        : column.dataType;
    case 'tinytext':
    case 'text':
    case 'mediumtext':
    case 'longtext':
      return 'text';
    case 'enum':
    case 'set':
      return 'text';
    default:
      return null;
  }
}

function mapNumericType(column) {
  switch (column.dataType) {
    case 'decimal':
    case 'numeric':
      if (column.numericPrecision && column.numericScale !== null && column.numericScale !== undefined) {
        return `numeric(${column.numericPrecision}, ${column.numericScale})`;
      }

      return 'numeric';
    case 'float':
      return 'real';
    case 'double':
      return 'double precision';
    default:
      return null;
  }
}

function mapDateType(column) {
  const precision = column.datetimePrecision === null || column.datetimePrecision === undefined
    ? ''
    : `(${column.datetimePrecision})`;

  switch (column.dataType) {
    case 'date':
      return 'date';
    case 'time':
      return `time${precision}`;
    case 'datetime':
    case 'timestamp':
      return `timestamp${precision}`;
    case 'year':
      return 'integer';
    default:
      return null;
  }
}

function mapBinaryType(column) {
  switch (column.dataType) {
    case 'binary':
    case 'varbinary':
    case 'tinyblob':
    case 'blob':
    case 'mediumblob':
    case 'longblob':
      return 'bytea';
    case 'bit':
      return column.columnType === 'bit(1)' ? 'boolean' : 'bit varying';
    default:
      return null;
  }
}

export function mapMariaDbColumnType(column) {
  return mapIntegerType(column)
    ?? mapCharacterType(column)
    ?? mapNumericType(column)
    ?? mapDateType(column)
    ?? mapBinaryType(column)
    ?? {
      json: 'jsonb',
      bool: 'boolean',
      boolean: 'boolean',
      uuid: 'uuid',
      geometry: 'text',
      point: 'text',
      linestring: 'text',
      polygon: 'text',
      multipoint: 'text',
      multilinestring: 'text',
      multipolygon: 'text',
      geometrycollection: 'text'
    }[column.dataType]
    ?? 'text';
}

export function isBooleanLikeColumn(column) {
  return mapsToBoolean(column);
}
