import Database from 'better-sqlite3';

/**
 * SQL console backend.
 *
 * By default queries run on a separate READ-ONLY SQLite connection, so
 * DELETE / DROP / UPDATE / INSERT etc. are rejected by SQLite itself, not by
 * string matching. On top of that every statement must be a single statement
 * that SQLite reports as read-only, and ATTACH / DETACH are refused.
 *
 * Set ASTRODB_SQL_ALLOW_WRITE=true to allow write statements again (they then
 * run on the main read-write connection).
 */

export type SqlResult =
  | { success: true; columns: string[]; rows: Record<string, unknown>[]; rowCount: number; truncated?: boolean }
  | { success: true; message: string; changes: number }
  | { success: false; error: string; status: number };

const MAX_ROWS = 10000;

export function createSqlConsole(opts: {
  dbFilePath: string;
  writeDb: Database.Database;
  allowWrite: boolean;
}) {
  const { dbFilePath, writeDb, allowWrite } = opts;
  const readDb = new Database(dbFilePath, { readonly: true, fileMustExist: true });

  function execute(sql: unknown): SqlResult {
    if (!sql || typeof sql !== 'string' || !sql.trim()) {
      return { success: false, error: 'Falta la consulta SQL', status: 400 };
    }
    // Allow (and ignore) a trailing semicolon; anything after it is a 2nd statement.
    const text = sql.trim().replace(/;\s*$/, '');

    if (/^\s*(ATTACH|DETACH)\b/i.test(text)) {
      return { success: false, error: 'ATTACH/DETACH no estan permesos', status: 403 };
    }

    let stmt: Database.Statement;
    try {
      // prepare() throws if the text holds more than one statement.
      stmt = readDb.prepare(text);
    } catch (err: any) {
      const msg = String(err?.message || err);
      if (!allowWrite || /more than one statement/i.test(msg)) {
        return { success: false, error: msg, status: 400 };
      }
      stmt = null as any;
    }

    if (stmt && stmt.readonly) {
      try {
        if (!stmt.reader) {
          stmt.run();
          return { success: true, message: 'Consulta executada', changes: 0 };
        }
        const rows: Record<string, unknown>[] = [];
        let truncated = false;
        for (const row of stmt.iterate() as IterableIterator<Record<string, unknown>>) {
          if (rows.length >= MAX_ROWS) { truncated = true; break; }
          rows.push(row);
        }
        const columns = stmt.columns().map(c => c.name);
        return { success: true, columns, rows, rowCount: rows.length, truncated };
      } catch (err: any) {
        return { success: false, error: String(err?.message || err), status: 400 };
      }
    }

    if (!allowWrite) {
      return {
        success: false,
        status: 403,
        error: 'La consola SQL és només de lectura. Només es permeten consultes de lectura (SELECT, EXPLAIN...). ' +
          'Per permetre escriptures, posa ASTRODB_SQL_ALLOW_WRITE=true al servidor.'
      };
    }

    try {
      const w = writeDb.prepare(text);
      if (w.reader) {
        const rows = w.all() as Record<string, unknown>[];
        return { success: true, columns: w.columns().map(c => c.name), rows, rowCount: rows.length };
      }
      const info = w.run();
      return { success: true, message: 'Consulta executada', changes: info.changes };
    } catch (err: any) {
      return { success: false, error: String(err?.message || err), status: 400 };
    }
  }

  return { allowWrite, execute };
}
