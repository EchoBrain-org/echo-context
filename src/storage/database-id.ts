import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';

/** The id stored in the database at `dbPath`, read without writing to it.
 * Null when there is no file, or it predates the id. */
export function readDatabaseId(dbPath: string): string | null {
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const table = db
      .prepare(
        `SELECT 1 FROM pragma_table_info('context_database') WHERE name = 'database_id'`,
      )
      .get();
    if (table === undefined) return null;
    const row = db
      .prepare('SELECT database_id AS id FROM context_database WHERE singleton_id = 1')
      .get() as { id: string } | undefined;
    return row?.id ?? null;
  } finally {
    db.close();
  }
}
