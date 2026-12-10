// Database access used by the whole application. Two adapters implement it:
// SQLite (local development, tests and the demo) and Postgres (Supabase in
// production). Queries use "?" placeholders; the Postgres adapter rewrites
// them. Every call is async so both adapters share one code path.

export type SqlValue = string | number | null | undefined;

export interface RunResult {
  /** Number of rows inserted, updated or deleted. */
  changes: number;
}

export interface Db {
  readonly dialect: "sqlite" | "postgres";
  get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): Promise<T[]>;
  run(sql: string, ...params: SqlValue[]): Promise<RunResult>;
  /** Runs one or more statements without parameters (schema changes). */
  exec(sql: string): Promise<void>;
  /**
   * Runs fn in a write transaction. Write transactions are serialized, so a
   * balance check and the write that depends on it cannot interleave with
   * another request. Calls nested inside fn become savepoints.
   */
  tx<T>(fn: () => Promise<T>): Promise<T>;
  /** True when called from inside tx(). */
  inTransaction(): boolean;
  close(): Promise<void>;
}
