#!/usr/bin/env node
// Sets up Salesforce for Big Think Rewards (IS-16986) with the Salesforce CLI:
//   1. Account fields for the rewards balance and tier, and the
//      "Big Think Rewards Integration" permission set (validated, then deployed).
//   2. The run-as user gets the permission set.
//   3. The "Big Think Rewards" Connected App, client credentials flow only,
//      running as that user (validated, then deployed).
//   4. A test sign-in with the new credentials.
// The credentials are written to salesforce/.env.salesforce.local (ignored by
// git) for entry into Vercel. They are never printed.
//
// Requirements: Salesforce CLI (`sf`) and a login to the target org:
//   sf org login web --alias btc-prod --instance-url https://<my-domain>.my.salesforce.com
//
// Usage:
//   node salesforce/deploy.mjs --target-org btc-prod --run-as <username> --contact <email> [--validate-only]

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(here, "force-app", "main", "default");
const envFile = path.join(here, ".env.salesforce.local");
const APP = "Big_Think_Rewards";
const PERMSET = "Big_Think_Rewards_Integration";

function args() {
  const out = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[name] = true;
    else out[name] = argv[++i];
  }
  return out;
}

function fail(message) {
  console.error(`\nStopped: ${message}`);
  process.exit(1);
}

/** Runs an sf command and returns its parsed --json output. */
function sf(commandArgs, { allowFailure = false } = {}) {
  const result = spawnSync("sf", [...commandArgs, "--json"], {
    encoding: "utf8",
    shell: process.platform === "win32",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) fail(`could not run the Salesforce CLI (${result.error.message}). Install it from https://developer.salesforce.com/tools/salesforcecli`);
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    fail(`unexpected output from "sf ${commandArgs.join(" ")}":\n${result.stdout}\n${result.stderr}`);
  }
  if (parsed.status !== 0 && !allowFailure) {
    const details = parsed.result?.details?.componentFailures ?? parsed.data?.details?.componentFailures;
    const failures = (Array.isArray(details) ? details : details ? [details] : [])
      .map((f) => `  - ${f.fullName ?? ""} (${f.componentType ?? ""}): ${f.problem}`)
      .join("\n");
    fail(`"sf ${commandArgs.slice(0, 3).join(" ")}" failed: ${parsed.message ?? parsed.name}${failures ? `\n${failures}` : ""}`);
  }
  return parsed;
}

function soqlString(value) {
  return `'${String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Copies the given metadata folders to a temp project, filling placeholders. */
function stage(folders, values) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "btc-rewards-sf-"));
  const target = path.join(dir, "force-app", "main", "default");
  for (const folder of folders) fs.cpSync(path.join(source, folder), path.join(target, folder), { recursive: true });
  fs.copyFileSync(path.join(here, "sfdx-project.json"), path.join(dir, "sfdx-project.json"));
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        let text = fs.readFileSync(full, "utf8");
        for (const [key, value] of Object.entries(values)) text = text.replaceAll(`{{${key}}}`, xmlEscape(value));
        fs.writeFileSync(full, text);
      }
    }
  };
  walk(target);
  return dir;
}

function xmlEscape(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function deploy(dir, org, label, validateOnly) {
  const sourceDir = path.join(dir, "force-app");
  console.log(`Validating ${label} (no changes yet)...`);
  // A dry run checks everything Salesforce would check, without saving.
  // (`deploy validate` would force Apex tests; this deploy contains no Apex.)
  sf(["project", "deploy", "start", "--dry-run", "--source-dir", sourceDir, "--target-org", org, "--test-level", "NoTestRun", "--wait", "30"]);
  console.log(`  Validation passed.`);
  if (validateOnly) return;
  console.log(`Deploying ${label}...`);
  sf(["project", "deploy", "start", "--source-dir", sourceDir, "--target-org", org, "--test-level", "NoTestRun", "--wait", "30"]);
  console.log(`  Deployed.`);
}

async function testToken(instanceUrl, clientId, clientSecret) {
  // A new Connected App can take several minutes to become usable.
  const deadline = Date.now() + 12 * 60 * 1000;
  let last = "";
  while (Date.now() < deadline) {
    const response = await fetch(`${instanceUrl}/services/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
    });
    if (response.ok) return true;
    last = `${response.status} ${await response.text()}`;
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, 30_000));
  }
  console.log(`\nLast response: ${last}`);
  return false;
}

async function main() {
  const opts = args();
  const org = opts["target-org"];
  const runAs = opts["run-as"];
  const contact = opts.contact;
  const validateOnly = Boolean(opts["validate-only"]);
  if (!org || !runAs || !contact || runAs === true || contact === true) {
    fail("usage: node salesforce/deploy.mjs --target-org <alias> --run-as <username> --contact <email> [--validate-only]");
  }

  const display = sf(["org", "display", "--target-org", org]).result;
  const instanceUrl = String(display.instanceUrl).replace(/\/+$/, "");
  console.log(`Target org: ${instanceUrl} (signed in as ${display.username})`);

  const users = sf(["data", "query", "--target-org", org, "--query", `SELECT Id, IsActive FROM User WHERE Username = ${soqlString(runAs)}`]).result.records;
  if (!users.length) fail(`no user with username ${runAs} in this org.`);
  if (!users[0].IsActive) fail(`user ${runAs} is inactive.`);

  // Step 1: fields and permission set.
  const step1 = stage(["objects", "permissionsets"], {});
  try {
    deploy(step1, org, "Account fields and permission set", validateOnly);
  } finally {
    fs.rmSync(step1, { recursive: true, force: true });
  }
  if (validateOnly) {
    console.log("\nValidate-only run: the Connected App is validated after the permission set exists, so run without --validate-only to continue.");
    return;
  }

  // Step 2: give the run-as user the permission set.
  const assigned = sf(["org", "assign", "permset", "--name", PERMSET, "--on-behalf-of", runAs, "--target-org", org], { allowFailure: true });
  if (assigned.status !== 0 && !/duplicate|already/i.test(JSON.stringify(assigned))) fail(`could not assign ${PERMSET}: ${assigned.message}`);
  console.log(`Permission set assigned to ${runAs}.`);

  // Step 3: the Connected App, with a generated secret.
  const secret = crypto.randomBytes(32).toString("hex").toUpperCase();
  const step3 = stage(["connectedApps"], { CONTACT_EMAIL: contact, RUN_AS_USERNAME: runAs, CONSUMER_SECRET: secret });
  try {
    deploy(step3, org, "Connected App", false);
  } finally {
    fs.rmSync(step3, { recursive: true, force: true });
  }

  // Read back the consumer key Salesforce generated.
  const retrieveDir = fs.mkdtempSync(path.join(os.tmpdir(), "btc-rewards-sf-retrieve-"));
  let clientId;
  try {
    fs.copyFileSync(path.join(here, "sfdx-project.json"), path.join(retrieveDir, "sfdx-project.json"));
    sf(["project", "retrieve", "start", "--metadata", `ConnectedApp:${APP}`, "--target-org", org, "--target-metadata-dir", path.join(retrieveDir, "mdapi"), "--unzip", "--wait", "10"]);
    const file = findFile(path.join(retrieveDir, "mdapi"), `${APP}.connectedApp`);
    const xml = file ? fs.readFileSync(file, "utf8") : "";
    clientId = xml.match(/<consumerKey>([^<]+)<\/consumerKey>/)?.[1];
  } finally {
    fs.rmSync(retrieveDir, { recursive: true, force: true });
  }
  if (!clientId) fail("deployed, but could not read the consumer key. Copy it from Setup > App Manager > Big Think Rewards > View > Manage Consumer Details.");

  fs.writeFileSync(
    envFile,
    [
      "# Big Think Rewards Salesforce credentials. Enter these in Vercel (Production),",
      "# then delete this file. Never commit or paste these values into chat or tickets.",
      `SALESFORCE_LOGIN_URL=${instanceUrl}`,
      `SALESFORCE_CLIENT_ID=${clientId}`,
      `SALESFORCE_CLIENT_SECRET=${secret}`,
      "SALESFORCE_ACCOUNT_POINTS_AVAILABLE_FIELD=Rewards_Points_Available__c",
      "SALESFORCE_ACCOUNT_POINTS_PENDING_FIELD=Rewards_Points_Pending__c",
      "SALESFORCE_ACCOUNT_TIER_FIELD=Rewards_Tier__c",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  console.log(`Credentials written to ${envFile}`);

  // Step 4: prove the credentials work.
  process.stdout.write("Testing sign-in with the new credentials (can take a few minutes after deploy)");
  const ok = await testToken(instanceUrl, clientId, secret);
  if (!ok) {
    fail(
      "the app deployed but sign-in did not succeed yet. Check Setup > App Manager > Big Think Rewards > Manage > Edit Policies: " +
        `Client Credentials Flow "Run As" should be ${runAs}, then rerun the token test or wait a few minutes.`,
    );
  }
  console.log("\nSign-in works. Next: copy the values from the credentials file into Vercel, then delete the file.");
}

function findFile(dir, suffix) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(full, suffix);
      if (found) return found;
    } else if (entry.name.endsWith(suffix)) return full;
  }
  return null;
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
