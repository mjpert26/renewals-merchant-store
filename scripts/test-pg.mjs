// Runs the test suite against a throwaway local Postgres server (no Docker or
// installed Postgres needed). Usage: npm run test:pg
import EmbeddedPostgres from "embedded-postgres";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "rewards-pg-"));
// initdb runs as an unprivileged user when started as root, so it needs access.
fs.chmodSync(base, 0o777);
const port = 54000 + Math.floor(Math.random() * 1000);
const server = new EmbeddedPostgres({ databaseDir: path.join(base, "data"), user: "postgres", password: "test", port, persistent: false });

let status = 1;
try {
  await server.initialise();
  await server.start();
  const result = spawnSync("npx", ["vitest", "run", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, TEST_PG_URL: `postgres://postgres:test@localhost:${port}/postgres` },
  });
  status = result.status ?? 1;
} finally {
  await server.stop();
  fs.rmSync(base, { recursive: true, force: true });
}
process.exit(status);
