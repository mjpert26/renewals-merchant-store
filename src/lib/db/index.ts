import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDemoMode } from "@/lib/env";
import { ADDED_COLUMNS, SCHEMA_SQL, SCHEMA_VERSION, postgresSchemaSql } from "./schema";
import { seedDemoData } from "./seed";
import { SqliteDb } from "./sqlite";
import { PostgresDb } from "./postgres";
import type { Db } from "./types";

export type { Db, SqlValue, RunResult } from "./types";
/** @deprecated Use Db. Kept so older imports keep compiling. */
export type DB = Db;

const globalForDb = globalThis as unknown as { __rewardsDb?: Promise<Db> };

export function dbPath(): string {
  if (process.env.REWARDS_DB_PATH) return process.env.REWARDS_DB_PATH;
  // Serverless hosts such as Vercel only allow writes under the OS temp
  // directory. The SQLite demo database there is per instance and resets on
  // cold starts; set DATABASE_URL to use Postgres (Supabase) instead.
  if (process.env.VERCEL) return path.join(os.tmpdir(), "rewards.db");
  return path.join(process.cwd(), "data", "rewards.db");
}

type OpenOptions = {
  /** Load the demo fixture into an empty database. Defaults to demo mode. */
  seed?: boolean;
};

/** Opens (and if needed creates, migrates and seeds) a SQLite database file. */
export async function openDatabase(file: string, options: OpenOptions = {}): Promise<Db> {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  return prepare(new SqliteDb(file), options);
}

/** Opens (and if needed migrates and seeds) a Postgres database. */
export async function openPostgres(connectionString: string, options: OpenOptions & { max?: number } = {}): Promise<Db> {
  return prepare(new PostgresDb(connectionString, { max: options.max }), options);
}

async function prepare(db: Db, options: OpenOptions): Promise<Db> {
  await migrate(db);
  const seed = options.seed ?? isDemoMode();
  if (seed) await seedIfEmpty(db);
  await bootstrapAdmins(db);
  return db;
}

async function seedIfEmpty(db: Db) {
  await db.tx(async () => {
    const seeded = await db.get("SELECT value FROM meta WHERE key = 'seeded'");
    if (seeded) return;
    await seedDemoData(db);
    await db.run("INSERT INTO meta (key, value) VALUES ('seeded', ?)", new Date().toISOString());
  });
}

/**
 * Creates staff accounts for the addresses in ADMIN_EMAILS (comma separated)
 * so a production database without the demo fixture has someone who can sign
 * in to the admin area. Existing users are left unchanged.
 */
async function bootstrapAdmins(db: Db) {
  const emails = (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^@\s]+@[^@\s]+$/.test(e));
  for (const email of emails) {
    await db.run(
      "INSERT INTO users (id, email, name, role, title, merchant_id) VALUES (?, ?, ?, 'admin', 'Staff', NULL) ON CONFLICT (email) DO NOTHING",
      newId("usr"),
      email,
      email.split("@")[0],
    );
  }
}

/**
 * Creates missing tables and adds columns that older databases lack. Every
 * step is idempotent, so it runs on every open.
 */
export async function migrate(db: Db): Promise<void> {
  if (db.dialect === "postgres") {
    await db.tx(async () => {
      await db.exec(postgresSchemaSql());
      await setSchemaVersion(db);
    });
    return;
  }
  // Columns must exist before SCHEMA_SQL runs, because it may index them.
  await db.tx(async () => {
    for (const { table, column, ddl } of ADDED_COLUMNS) {
      const exists = await db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table);
      if (!exists) continue;
      const columns = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
      if (!columns.some((c) => c.name === column)) await db.exec(ddl);
    }
    await db.exec(SCHEMA_SQL);
    await setSchemaVersion(db);
  });
}

async function setSchemaVersion(db: Db) {
  await db.run(
    "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    String(SCHEMA_VERSION),
  );
}

function openConfigured(): Promise<Db> {
  // POSTGRES_URL is the name the Supabase integration for Vercel uses.
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (url) return openPostgres(url);
  return openDatabase(dbPath());
}

/** Process-wide database used by the application. */
export function getDb(): Promise<Db> {
  if (!globalForDb.__rewardsDb) {
    const opening = openConfigured();
    globalForDb.__rewardsDb = opening;
    // Let the next request retry if opening failed (for example, a network error).
    opening.catch(() => {
      if (globalForDb.__rewardsDb === opening) globalForDb.__rewardsDb = undefined;
    });
  }
  return globalForDb.__rewardsDb;
}

/** Every table, children first, for wiping demo data. */
const RESET_ORDER = [
  "dismissals",
  "sync_issues",
  "crm_outbox",
  "login_tokens",
  "audit_log",
  "program_settings",
  "support_requests",
  "notification_preferences",
  "milestones_awarded",
  "referrals",
  "redemption_events",
  "redemptions",
  "reward_variants",
  "rewards",
  "funding_events",
  "ledger_entries",
  "point_accounts",
  "users",
  "merchants",
  "meta",
];

/**
 * Deletes all data and recreates the demo fixture. Demo mode only; callers
 * must check permissions.
 */
export async function resetDatabase(): Promise<Db> {
  const db = await getDb();
  if (db.dialect === "postgres") {
    await db.exec(`TRUNCATE ${RESET_ORDER.join(", ")} RESTART IDENTITY`);
  } else {
    await db.tx(async () => {
      for (const table of RESET_ORDER) await db.run(`DELETE FROM ${table}`);
    });
  }
  await migrate(db);
  await seedIfEmpty(db);
  await bootstrapAdmins(db);
  return db;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Runs fn inside a serialized write transaction (see Db.tx). */
export function inWriteTransaction<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  return db.tx(fn);
}
