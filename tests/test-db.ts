import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { openDatabase, openPostgres, type Db } from "@/lib/db";

/**
 * A new, seeded database for one test. SQLite by default; when TEST_PG_URL is
 * set (see `npm run test:pg`), a fresh Postgres database on that server.
 */
export async function freshDb(prefix = "rewards-test-"): Promise<Db> {
  const server = process.env.TEST_PG_URL;
  if (!server) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    return openDatabase(path.join(dir, "test.db"));
  }
  const name = `t_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: server });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(server);
  url.pathname = `/${name}`;
  return openPostgres(url.toString(), { seed: true, max: 2 });
}
