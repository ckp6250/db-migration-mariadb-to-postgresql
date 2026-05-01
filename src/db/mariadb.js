import * as mariadb from 'mariadb';

export function createMariaDbPool(config) {
  return mariadb.createPool(config);
}

export async function checkMariaDbConnection(pool) {
  const connection = await pool.getConnection();

  try {
    const rows = await connection.query('SELECT 1 AS ok');
    return rows[0]?.ok === 1;
  } finally {
    connection.release();
  }
}
