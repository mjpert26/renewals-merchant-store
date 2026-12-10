import Database from "better-sqlite3";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db, RunResult, SqlValue } from "./types";

/**
 * SQLite adapter. One connection is shared by every request in the process,
 * so a mutex serializes top-level work: while one request is inside a
 * transaction, no other request's statements can run on the connection and
 * become part of it. Statements issued inside the transaction (tracked with
 * AsyncLocalStorage) bypass the mutex.
 */
export class SqliteDb implements Db {
  readonly dialect = "sqlite" as const;
  readonly raw: Database.Database;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly scope = new AsyncLocalStorage<{ depth: number }>();
  private savepoint = 0;

  constructor(file: string) {
    this.raw = new Database(file);
    this.raw.pragma("journal_mode = WAL");
    this.raw.pragma("foreign_keys = ON");
    this.raw.pragma("busy_timeout = 5000");
  }

  private exclusive<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.scope.getStore()) return Promise.resolve().then(fn);
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  get<T>(sql: string, ...params: SqlValue[]): Promise<T | undefined> {
    return this.exclusive(() => this.raw.prepare(sql).get(...normalize(params)) as T | undefined);
  }

  all<T>(sql: string, ...params: SqlValue[]): Promise<T[]> {
    return this.exclusive(() => this.raw.prepare(sql).all(...normalize(params)) as T[]);
  }

  run(sql: string, ...params: SqlValue[]): Promise<RunResult> {
    return this.exclusive(() => ({ changes: this.raw.prepare(sql).run(...normalize(params)).changes }));
  }

  exec(sql: string): Promise<void> {
    return this.exclusive(() => {
      this.raw.exec(sql);
    });
  }

  tx<T>(fn: () => Promise<T>): Promise<T> {
    const current = this.scope.getStore();
    if (current) {
      const name = `sp_${++this.savepoint}`;
      return (async () => {
        this.raw.exec(`SAVEPOINT ${name}`);
        try {
          const result = await this.scope.run({ depth: current.depth + 1 }, fn);
          this.raw.exec(`RELEASE ${name}`);
          return result;
        } catch (error) {
          this.raw.exec(`ROLLBACK TO ${name}`);
          this.raw.exec(`RELEASE ${name}`);
          throw error;
        }
      })();
    }
    return this.exclusive(async () => {
      this.raw.exec("BEGIN IMMEDIATE");
      try {
        const result = await this.scope.run({ depth: 1 }, fn);
        this.raw.exec("COMMIT");
        return result;
      } catch (error) {
        if (this.raw.inTransaction) this.raw.exec("ROLLBACK");
        throw error;
      }
    });
  }

  inTransaction(): boolean {
    return Boolean(this.scope.getStore());
  }

  async close(): Promise<void> {
    await this.queue;
    this.raw.close();
  }
}

// better-sqlite3 rejects undefined; treat it as NULL like the Postgres driver.
function normalize(params: SqlValue[]): (string | number | null)[] {
  return params.map((p) => (p === undefined ? null : p));
}
