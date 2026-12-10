import pg from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db, RunResult, SqlValue } from "./types";

// COUNT and BIGINT columns come back as int8, SUM as numeric. Every value the
// app stores is far below Number.MAX_SAFE_INTEGER, so return plain numbers
// (the same shape the SQLite adapter returns).
pg.types.setTypeParser(20, (value) => Number(value));
pg.types.setTypeParser(1700, (value) => Number(value));

/** Lock key for serializing write transactions (see Db.tx). */
const WRITE_LOCK_KEY = 4_811_016;

/**
 * Rewrites the portable SQL the app uses into Postgres SQL:
 * - "?" placeholders become $1, $2, ... (ignoring "?" inside string literals);
 * - camelCase aliases (AS updatedAt) are quoted so Postgres keeps their case;
 * - rowid (SQLite's implicit insertion order) maps to the seq column that the
 *   Postgres schema adds to the tables that are ordered by it.
 */
export function toPostgresSql(sql: string): string {
  let out = "";
  let n = 0;
  let quote: string | null = null;
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) quote = null;
      out += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === "?") {
      out += `$${++n}`;
    } else {
      out += ch;
    }
  }
  return out.replace(/\bAS\s+([a-z]+[A-Z]\w*)/g, 'AS "$1"').replace(/\browid\b/g, "seq");
}

/**
 * Removes sslmode and other TLS query parameters. node-postgres treats
 * sslmode=require (which Supabase connection strings include) as full
 * certificate verification, and those parameters would override the ssl
 * option set below.
 */
function withoutSslParams(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    for (const key of ["sslmode", "sslcert", "sslkey", "sslrootcert", "uselibpqcompat", "supa"]) url.searchParams.delete(key);
    return url.toString();
  } catch {
    return connectionString;
  }
}

type Scope = { client: pg.PoolClient; savepoints: number };

export class PostgresDb implements Db {
  readonly dialect = "postgres" as const;
  private readonly pool: pg.Pool;
  private readonly scope = new AsyncLocalStorage<Scope>();

  constructor(connectionString: string, options: { max?: number } = {}) {
    this.pool = new pg.Pool({
      connectionString: withoutSslParams(connectionString),
      max: options.max ?? 5,
      // Supabase requires TLS; local and test servers do not offer it.
      ssl: /localhost|127\.0\.0\.1/.test(connectionString) ? undefined : { rejectUnauthorized: false },
    });
  }

  private async query(sql: string, params: SqlValue[]) {
    const text = toPostgresSql(sql);
    const values = params.map((p) => (p === undefined ? null : p));
    const scoped = this.scope.getStore();
    return scoped ? scoped.client.query(text, values) : this.pool.query(text, values);
  }

  async get<T>(sql: string, ...params: SqlValue[]): Promise<T | undefined> {
    const result = await this.query(sql, params);
    return result.rows[0] as T | undefined;
  }

  async all<T>(sql: string, ...params: SqlValue[]): Promise<T[]> {
    const result = await this.query(sql, params);
    return result.rows as T[];
  }

  async run(sql: string, ...params: SqlValue[]): Promise<RunResult> {
    const result = await this.query(sql, params);
    return { changes: result.rowCount ?? 0 };
  }

  async exec(sql: string): Promise<void> {
    const scoped = this.scope.getStore();
    await (scoped ? scoped.client.query(sql) : this.pool.query(sql));
  }

  async tx<T>(fn: () => Promise<T>): Promise<T> {
    const current = this.scope.getStore();
    if (current) {
      const name = `sp_${++current.savepoints}`;
      await current.client.query(`SAVEPOINT ${name}`);
      try {
        const result = await fn();
        await current.client.query(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        await current.client.query(`ROLLBACK TO SAVEPOINT ${name}`);
        throw error;
      }
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize write transactions across every server instance, matching
      // SQLite's BEGIN IMMEDIATE. The lock is released at COMMIT/ROLLBACK.
      await client.query("SELECT pg_advisory_xact_lock($1)", [WRITE_LOCK_KEY]);
      const result = await this.scope.run({ client, savepoints: 0 }, fn);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  inTransaction(): boolean {
    return Boolean(this.scope.getStore());
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
