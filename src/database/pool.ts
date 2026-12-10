import pg from 'pg';

export type Database = Pick<pg.Pool, 'query' | 'end'>;

export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

/** Readiness probe: true only if the database answers a trivial query. */
export async function isDatabaseReady(db: Pick<pg.Pool, 'query'>): Promise<boolean> {
  try {
    await db.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
