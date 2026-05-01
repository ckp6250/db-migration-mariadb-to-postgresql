export function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}

export function quoteMariaIdentifier(identifier) {
  return `\`${String(identifier).replaceAll('`', '``')}\``;
}

export function qualifiedName(schema, table) {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
}

export function mariaQualifiedName(database, table) {
  return `${quoteMariaIdentifier(database)}.${quoteMariaIdentifier(table)}`;
}

export function buildPlaceholders(rowCount, columnCount) {
  const rows = [];
  let index = 1;

  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const columns = [];

    for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
      columns.push(`$${index}`);
      index += 1;
    }

    rows.push(`(${columns.join(', ')})`);
  }

  return rows.join(', ');
}
