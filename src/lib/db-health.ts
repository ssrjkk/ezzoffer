import type Database from 'better-sqlite3';

// A load-balancer probe should not keep the synchronous SQLite connection
// waiting for the application's full writer timeout.
const PROBE_BUSY_TIMEOUT_MS = 200;

/** Exercise the write path without changing any rows or application metadata. */
export function probeDatabaseWrites(database: Database.Database): void {
  const previousTimeout = database.pragma('busy_timeout', { simple: true }) as number;
  database.pragma(`busy_timeout = ${Math.min(previousTimeout, PROBE_BUSY_TIMEOUT_MS)}`);
  try {
    // SQLite still checks writer access and takes a write lock for an UPDATE
    // with a false predicate. No application row can match it.
    database.prepare('UPDATE meta SET value = value WHERE 0').run();
  } finally {
    database.pragma(`busy_timeout = ${previousTimeout}`);
  }
}
