import { isBooleanLikeColumn } from '../schema/type-mapping.js';

function bitBufferToNumber(value) {
  if (!Buffer.isBuffer(value)) {
    return Number(value);
  }

  let result = 0;

  for (const byte of value.values()) {
    result = (result << 8) + byte;
  }

  return result;
}

function stripNullCharacters(value) {
  return typeof value === 'string'
    ? value.replaceAll('\u0000', '')
    : value;
}

export function transformValue(value, column) {
  if (value === null || value === undefined) {
    return null;
  }

  if (['date', 'datetime', 'timestamp'].includes(column.dataType) && String(value).startsWith('0000-00-00')) {
    return null;
  }

  if (isBooleanLikeColumn(column)) {
    if (Buffer.isBuffer(value)) {
      return bitBufferToNumber(value) === 1;
    }

    return value === true || value === 1 || value === '1';
  }

  if (column.dataType === 'json') {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }

  if (column.dataType === 'bit' && Buffer.isBuffer(value)) {
    return bitBufferToNumber(value).toString(2);
  }

  if (['geometry', 'point', 'linestring', 'polygon', 'multipoint', 'multilinestring', 'multipolygon', 'geometrycollection'].includes(column.dataType)) {
    return stripNullCharacters(Buffer.isBuffer(value) ? value.toString('hex') : String(value));
  }

  return stripNullCharacters(value);
}

export function transformRow(row, columns) {
  return columns.map((column) => transformValue(row[column.columnName], column));
}
