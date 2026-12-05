import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { D1DatabaseLike, D1PreparedStatementLike } from './d1Store.ts';

/**
 * Node-only adapter exposing a `node:sqlite` DatabaseSync instance behind the Cloudflare
 * `D1DatabaseLike` interface so `d1ArchiveExporter`, `r2Compactor`, and `r2Rehydrator`
 * share identical SQL paths on local SQLite and Cloudflare D1.
 */
export function createSqliteD1Adapter(db: DatabaseSync): D1DatabaseLike {
  return {
    prepare(sql: string): D1PreparedStatementLike {
      const stmt = db.prepare(sql);
      let bound: SQLInputValue[] = [];
      const wrapper: D1PreparedStatementLike = {
        bind(...values: unknown[]): D1PreparedStatementLike {
          bound = values.map((v) => (v === undefined ? null : (v as SQLInputValue)));
          return wrapper;
        },
        async all<T = Record<string, unknown>>(): Promise<{ results?: T[] }> {
          const rows = stmt.all(...bound) as T[];
          return { results: rows };
        },
        async first<T = Record<string, unknown>>(): Promise<T | null> {
          const row = stmt.get(...bound) as T | undefined;
          return row ?? null;
        },
        async run(): Promise<unknown> {
          return stmt.run(...bound);
        },
      };
      return wrapper;
    },
    async batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out: unknown[] = [];
        for (const s of statements) {
          out.push(await s.run());
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    },
    async exec(sql: string): Promise<unknown> {
      db.exec(sql);
      return {};
    },
  };
}
