import type { DB } from "@/lib/db";
import { inWriteTransaction, newId, nowIso } from "@/lib/db";
import { recordFundingEvent, releaseFundingEvent, type FundingEventInput } from "@/lib/domain/funding";
import { getSettings } from "@/lib/domain/settings-store";
import { tierFor, type ProgramSettings } from "@/lib/domain/settings";
import { ensureAccount, getAccount, postEntry } from "@/lib/domain/ledger";
import { hasSyncIssue, openSyncIssue } from "@/lib/domain/sync-issues";
import { markOutboxError, markOutboxSent, pendingOutbox } from "@/lib/domain/crm-outbox";
import type { Actor } from "@/lib/domain/audit";
import { DomainError } from "@/lib/domain/errors";
import type { SalesforceApi } from "./client";
import {
  TASK_OPEN_STATUS,
  PAID_IN_FIELDS,
  SYNC_BATCH_SIZE,
  accountOwnerQuery,
  commissionCents,
  dealTypeFor,
  fundedAmountCents,
  fundedAtIso,
  fundedOpportunitiesQuery,
  isCustomFieldName,
  isSalesforceId,
  normalizeEmail,
  paidInQuery,
  type SfFundedOpportunity,
} from "./fields";

export const SALESFORCE_ACTOR: Actor = { id: "integration:salesforce", name: "Salesforce sync" };

/** Fundings for the same business and amount this close together are held as possible duplicates. */
export const DUPLICATE_WINDOW_DAYS = 7;

/** Settings that come from the environment rather than the admin screen. */
export interface SalesforceSyncOptions {
  /** Earliest funded date to import (YYYY-MM-DD). Defaults to the day of the first sync. */
  fundedOnOrAfter?: string | null;
  /** Opportunity lookup to the referring client's Account, once the team adds one. */
  referredByField?: string | null;
  /** Account fields that receive the rewards balance, once the team adds them. */
  accountFields?: { available?: string | null; pending?: string | null; tier?: string | null };
  now?: Date;
}

export function syncOptionsFromEnv(): SalesforceSyncOptions {
  const field = (name: string) => {
    const value = process.env[name]?.trim();
    return value && isCustomFieldName(value) ? value : null;
  };
  return {
    fundedOnOrAfter: process.env.SALESFORCE_SYNC_START?.trim() || null,
    referredByField: field("SALESFORCE_REFERRED_BY_FIELD"),
    accountFields: {
      available: field("SALESFORCE_ACCOUNT_POINTS_AVAILABLE_FIELD"),
      pending: field("SALESFORCE_ACCOUNT_POINTS_PENDING_FIELD"),
      tier: field("SALESFORCE_ACCOUNT_TIER_FIELD"),
    },
  };
}

export interface SyncReport {
  startedAt: string;
  finishedAt: string;
  fetched: number;
  merchantsCreated: number;
  merchantsUpdated: number;
  fundingsRecorded: number;
  fundingsAlreadyRecorded: number;
  fundingsHeld: number;
  pointsReleased: number;
  referralBonuses: number;
  tasksSent: number;
  tasksFailed: number;
  accountsUpdated: number;
  issuesOpened: number;
  moreToSync: boolean;
  errors: string[];
}

async function meta(db: DB, key: string): Promise<string | null> {
  return (await db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", key))?.value ?? null;
}

async function setMeta(db: DB, key: string, value: string) {
  await db.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
}

export async function lastSyncReport(db: DB): Promise<SyncReport | null> {
  const value = await meta(db, "salesforce_last_report");
  return value ? (JSON.parse(value) as SyncReport) : null;
}

// ----- Merchants -----

type MerchantRow = { id: string; email: string; first_funded_at: string | null };

async function referralCodeFor(db: DB, businessName: string): Promise<string> {
  const stem = businessName.toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 8) || "CLIENT";
  for (let i = 0; i < 10; i++) {
    const code = `${stem}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    if (!(await db.get("SELECT 1 FROM merchants WHERE referral_code = ?", code))) return code;
  }
  return `${stem}-${newId("r").slice(2, 10).toUpperCase()}`;
}

/** Creates or refreshes the merchant for an opportunity's Account. Rep and business details always follow Salesforce. */
async function upsertMerchant(db: DB, opp: SfFundedOpportunity, fundedAt: string, report: SyncReport): Promise<string> {
  const accountId = opp.AccountId!;
  const account = opp.Account;
  const contact = opp.csbs__Owner__r;
  const email = normalizeEmail(contact?.Email);
  const businessName = account?.Name?.trim() || "Unnamed business";
  const repName = account?.Owner?.Name?.trim() || "Your Big Think Capital rep";
  const repEmail = normalizeEmail(account?.Owner?.Email);
  const now = nowIso();

  const existing = await db.get<MerchantRow>("SELECT id, email, first_funded_at FROM merchants WHERE external_ref = ?", accountId);
  let merchantId: string;
  if (existing) {
    merchantId = existing.id;
    const firstFunded = existing.first_funded_at && existing.first_funded_at < fundedAt ? existing.first_funded_at : fundedAt;
    await db.run(
      `UPDATE merchants SET business_name = ?, account_manager = ?, rep_email = ?,
         owner_first_name = COALESCE(NULLIF(?, ''), owner_first_name), owner_last_name = COALESCE(NULLIF(?, ''), owner_last_name),
         email = COALESCE(?, email), phone = COALESCE(NULLIF(?, ''), phone),
         city = COALESCE(NULLIF(?, ''), city), state = COALESCE(NULLIF(?, ''), state), industry = COALESCE(NULLIF(?, ''), industry),
         first_funded_at = ?, member_since = ?, crm_synced_at = ?
       WHERE id = ?`,
      businessName,
      repName,
      repEmail,
      contact?.FirstName?.trim() ?? "",
      contact?.LastName?.trim() ?? "",
      email,
      contact?.Phone?.trim() || account?.Phone?.trim() || "",
      account?.BillingCity?.trim() ?? "",
      account?.BillingState?.trim() ?? "",
      account?.Industry?.trim() ?? "",
      firstFunded,
      firstFunded.slice(0, 10),
      now,
      merchantId,
    );
    report.merchantsUpdated++;
  } else {
    merchantId = newId("mer");
    const referralCode = await referralCodeFor(db, businessName);
    await db.run(
      `INSERT INTO merchants (id, business_name, owner_first_name, owner_last_name, email, phone, city, state, industry, member_since,
         referral_code, account_manager, external_ref, rep_email, first_funded_at, crm_synced_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      merchantId,
      businessName,
      contact?.FirstName?.trim() ?? "",
      contact?.LastName?.trim() ?? "",
      email ?? "",
      contact?.Phone?.trim() || account?.Phone?.trim() || "",
      account?.BillingCity?.trim() ?? "",
      account?.BillingState?.trim() ?? "",
      account?.Industry?.trim() ?? "",
      fundedAt.slice(0, 10),
      referralCode,
      repName,
      accountId,
      repEmail,
      fundedAt,
      now,
      now,
    );
    await ensureAccount(db, merchantId);
    report.merchantsCreated++;
  }
  await ensureMerchantLogin(db, merchantId, accountId, email, contact, businessName, report);
  return merchantId;
}

/** Gives the client a sign-in (by email) when the contact email is usable and not taken. */
async function ensureMerchantLogin(
  db: DB,
  merchantId: string,
  accountId: string,
  email: string | null,
  contact: SfFundedOpportunity["csbs__Owner__r"],
  businessName: string,
  report: SyncReport,
) {
  if (await db.get("SELECT 1 FROM users WHERE merchant_id = ?", merchantId)) return;
  if (!email) {
    if (await openSyncIssue(db, { kind: "missing_email", externalId: accountId, merchantId, summary: `${businessName} has no contact email on its funded deal, so the client cannot sign in.` })) {
      report.issuesOpened++;
    }
    return;
  }
  const taken = await db.get<{ merchant_id: string | null }>("SELECT merchant_id FROM users WHERE email = ?", email);
  if (taken) {
    if (
      await openSyncIssue(db, {
        kind: "shared_email",
        externalId: accountId,
        merchantId,
        summary: `${businessName} uses a contact email that already signs in to another account. Merge the accounts or update the contact in Salesforce.`,
      })
    ) {
      report.issuesOpened++;
    }
    return;
  }
  const name = [contact?.FirstName?.trim(), contact?.LastName?.trim()].filter(Boolean).join(" ") || businessName;
  await db.run(
    "INSERT INTO users (id, email, name, role, title, merchant_id) VALUES (?, ?, ?, 'merchant', NULL, ?)",
    newId("usr"),
    email,
    name,
    merchantId,
  );
}

// ----- Fundings -----

/**
 * A funding is a possible duplicate when the same business (same merchant, or
 * another merchant with the same contact email, which is how one client shows
 * up through two channels) already has a funding of the same amount within
 * DUPLICATE_WINDOW_DAYS from a different opportunity.
 */
async function findPossibleDuplicate(
  db: DB,
  merchantId: string,
  input: FundingEventInput,
): Promise<{ external_id: string } | null> {
  const windowMs = DUPLICATE_WINDOW_DAYS * 86_400_000;
  const fundedMs = new Date(input.fundedAt).getTime();
  return (
    (await db.get<{ external_id: string }>(
      `SELECT f.external_id FROM funding_events f JOIN merchants m ON m.id = f.merchant_id
       WHERE f.status != 'reversed' AND f.external_id != ? AND f.funded_amount_cents = ?
         AND (f.merchant_id = ? OR (m.email != '' AND m.email = (SELECT email FROM merchants WHERE id = ?)))
         AND f.funded_at BETWEEN ? AND ?
       LIMIT 1`,
      input.externalId,
      input.fundedAmountCents,
      merchantId,
      merchantId,
      new Date(fundedMs - windowMs).toISOString(),
      new Date(fundedMs + windowMs).toISOString(),
    )) ?? null
  );
}

async function applyOpportunity(db: DB, opp: SfFundedOpportunity, settings: ProgramSettings, opts: SalesforceSyncOptions, report: SyncReport) {
  if (!opp.AccountId || !isSalesforceId(opp.AccountId)) return;
  const alreadyRecorded = await db.get<{ merchant_id: string }>(
    "SELECT merchant_id FROM funding_events WHERE source = 'salesforce' AND external_id = ?",
    opp.Id,
  );

  const fundedAt = fundedAtIso(opp);
  const amountCents = fundedAmountCents(opp);
  if (!fundedAt || amountCents <= 0) {
    if (await openSyncIssue(db, { kind: "missing_amount", externalId: opp.Id, summary: `Funded deal ${opp.Id} has no funded amount or date in Salesforce.` })) {
      report.issuesOpened++;
    }
    return;
  }

  await inWriteTransaction(db, async () => {
    const merchantId = await upsertMerchant(db, opp, fundedAt, report);
    if (alreadyRecorded) {
      report.fundingsAlreadyRecorded++;
    } else if (!(await hasSyncIssue(db, "possible_duplicate", opp.Id))) {
      const hasPrior = Boolean(
        await db.get(
          "SELECT 1 FROM funding_events WHERE merchant_id = ? AND funded_at < ? AND status != 'reversed'",
          merchantId,
          fundedAt,
        ),
      );
      const input: FundingEventInput = {
        source: "salesforce",
        externalId: opp.Id,
        merchantRef: merchantId,
        dealType: dealTypeFor(opp, hasPrior),
        fundedAmountCents: amountCents,
        commissionCents: commissionCents(opp, settings.earning.commissionMeasure),
        fundedAt,
      };
      const duplicate = await findPossibleDuplicate(db, merchantId, input);
      if (duplicate) {
        await openSyncIssue(db, {
          kind: "possible_duplicate",
          externalId: opp.Id,
          merchantId,
          funding: input,
          summary: `Same business and funded amount as deal ${duplicate.external_id} within ${DUPLICATE_WINDOW_DAYS} days. Points are held until staff review.`,
        });
        report.fundingsHeld++;
        report.issuesOpened++;
      } else {
        try {
          await recordFundingEvent(db, input, { actor: SALESFORCE_ACTOR, payload: { opportunityId: opp.Id, type: opp.Type } });
          report.fundingsRecorded++;
        } catch (error) {
          if (!(error instanceof DomainError)) throw error;
          if (await openSyncIssue(db, { kind: "rejected", externalId: opp.Id, merchantId, summary: error.message })) report.issuesOpened++;
        }
      }
    }
    if (opts.referredByField) await applyReferral(db, opp, opts.referredByField, settings, report);
  });
}

/** Credits the referring client when a referred deal funds. One bonus per opportunity, capped per year. */
async function applyReferral(db: DB, opp: SfFundedOpportunity, field: string, settings: ProgramSettings, report: SyncReport) {
  const referrerAccountId = opp[field];
  if (typeof referrerAccountId !== "string" || !isSalesforceId(referrerAccountId) || referrerAccountId === opp.AccountId) return;
  const referrer = await db.get<{ id: string }>("SELECT id FROM merchants WHERE external_ref = ?", referrerAccountId);
  if (!referrer || settings.bonuses.referralFunded <= 0) return;
  const yearStart = `${new Date().getUTCFullYear()}-01-01T00:00:00.000Z`;
  const { used } = (await db.get<{ used: number }>(
    "SELECT COUNT(*) AS used FROM ledger_entries WHERE merchant_id = ? AND ref_type = 'salesforce_referral' AND created_at >= ?",
    referrer.id,
    yearStart,
  ))!;
  if (used >= settings.referrals.maxPerYear) return;
  const { duplicate } = await postEntry(db, {
    merchantId: referrer.id,
    type: "bonus",
    availableDelta: settings.bonuses.referralFunded,
    pendingDelta: 0,
    title: "Referral bonus",
    detail: `A business you referred (${opp.Account?.Name ?? "referred client"}) was funded`,
    refType: "salesforce_referral",
    refId: opp.Id,
    idempotencyKey: `salesforce:referral:${opp.Id}`,
    createdBy: SALESFORCE_ACTOR.id,
  });
  if (!duplicate) report.referralBonuses++;
}

/** Releases pending Salesforce points whose deal has reached the paid-in milestone. */
async function releaseByMilestone(db: DB, api: SalesforceApi, settings: ProgramSettings, report: SyncReport) {
  if (settings.release.rule !== "paid_in_milestone") return;
  const field = PAID_IN_FIELDS[settings.release.paidInMilestonePercent];
  if (!field) return;
  const pending = await db.all<{ id: string; external_id: string }>(
    "SELECT id, external_id FROM funding_events WHERE source = 'salesforce' AND status = 'pending'",
  );
  for (let i = 0; i < pending.length; i += 200) {
    const chunk = pending.slice(i, i + 200);
    const rows = await api.query<Record<string, unknown> & { Id: string }>(
      paidInQuery(chunk.map((c) => c.external_id), settings.release.paidInMilestonePercent),
    );
    const reached = new Set(rows.filter((r) => r[field] === true).map((r) => r.Id));
    for (const event of chunk) {
      if (!reached.has(event.external_id)) continue;
      await releaseFundingEvent(db, event.id, SALESFORCE_ACTOR);
      report.pointsReleased++;
    }
  }
}

// ----- Write-back -----

/** Creates a Salesforce Task for each queued outbox message, assigned to the Account's current owner. */
export async function deliverOutbox(db: DB, api: SalesforceApi, report?: SyncReport) {
  const today = new Date().toISOString().slice(0, 10);
  for (const item of await pendingOutbox(db)) {
    const merchant = await db.get<{ external_ref: string | null }>("SELECT external_ref FROM merchants WHERE id = ?", item.merchantId);
    if (!merchant?.external_ref || !isSalesforceId(merchant.external_ref)) {
      await markOutboxError(db, item.id, "This merchant is not linked to a Salesforce account.");
      if (report) report.tasksFailed++;
      continue;
    }
    try {
      // The rep changes over time, so look the owner up at send time.
      const [account] = await api.query<{ Id: string; OwnerId: string }>(accountOwnerQuery(merchant.external_ref));
      if (!account) throw new Error("The Salesforce account no longer exists.");
      const taskId = await api.create("Task", {
        Subject: item.subject,
        Description: item.body,
        WhatId: account.Id,
        OwnerId: account.OwnerId,
        Status: TASK_OPEN_STATUS,
        Priority: item.kind === "reward_claim" ? "High" : "Normal",
        ActivityDate: today,
      });
      await markOutboxSent(db, item.id, taskId);
      if (report) report.tasksSent++;
    } catch (error) {
      await markOutboxError(db, item.id, error instanceof Error ? error.message : String(error));
      if (report) report.tasksFailed++;
    }
  }
}

/** Writes balance and tier to the Account for merchants whose balance changed since the last push. */
async function pushAccountBalances(db: DB, api: SalesforceApi, opts: SalesforceSyncOptions, settings: ProgramSettings, report: SyncReport) {
  const fields = opts.accountFields ?? {};
  if (!fields.available && !fields.pending && !fields.tier) return;
  const rows = await db.all<{ id: string; external_ref: string }>(
    `SELECT m.id, m.external_ref FROM merchants m JOIN point_accounts a ON a.merchant_id = m.id
     WHERE m.external_ref IS NOT NULL AND (m.crm_pushed_at IS NULL OR m.crm_pushed_at < a.updated_at) LIMIT 500`,
  );
  for (const row of rows) {
    if (!isSalesforceId(row.external_ref)) continue;
    const account = await getAccount(db, row.id);
    const update: Record<string, unknown> = {};
    if (fields.available) update[fields.available] = account.available;
    if (fields.pending) update[fields.pending] = account.pending;
    if (fields.tier) update[fields.tier] = tierFor(account.lifetimeEarned, settings).current.name;
    try {
      await api.update("Account", row.external_ref, update);
      await db.run("UPDATE merchants SET crm_pushed_at = ? WHERE id = ?", nowIso(), row.id);
      report.accountsUpdated++;
    } catch (error) {
      report.errors.push(`Account ${row.external_ref}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// ----- Entry point -----

/**
 * One sync pass: import funded deals changed since the last pass, release
 * points by paid-in milestone (when that rule is on), deliver rep Tasks and
 * push balances. Every step is idempotent, so overlapping or repeated runs
 * are safe.
 */
export async function runSalesforceSync(db: DB, api: SalesforceApi, opts: SalesforceSyncOptions = {}): Promise<SyncReport> {
  const now = opts.now ?? new Date();
  const report: SyncReport = {
    startedAt: now.toISOString(),
    finishedAt: "",
    fetched: 0,
    merchantsCreated: 0,
    merchantsUpdated: 0,
    fundingsRecorded: 0,
    fundingsAlreadyRecorded: 0,
    fundingsHeld: 0,
    pointsReleased: 0,
    referralBonuses: 0,
    tasksSent: 0,
    tasksFailed: 0,
    accountsUpdated: 0,
    issuesOpened: 0,
    moreToSync: false,
    errors: [],
  };
  const settings = await getSettings(db);

  // Funded-date floor: deals funded before it never earn points. Fixed on the
  // first run so later edits to old deals do not import history by accident.
  let floor = await meta(db, "salesforce_funded_floor");
  if (!floor) {
    floor = opts.fundedOnOrAfter && /^\d{4}-\d{2}-\d{2}$/.test(opts.fundedOnOrAfter) ? opts.fundedOnOrAfter : now.toISOString().slice(0, 10);
    await setMeta(db, "salesforce_funded_floor", floor);
  }
  const watermark = (await meta(db, "salesforce_watermark")) ?? `${floor}T00:00:00.000Z`;

  try {
    const opportunities = await api.query<SfFundedOpportunity>(
      fundedOpportunitiesQuery({
        modifiedSince: watermark,
        fundedOnOrAfter: floor,
        requireCommissionReceived: settings.earning.requireCommissionReceived,
        referredByField: opts.referredByField,
      }),
    );
    report.fetched = opportunities.length;
    report.moreToSync = opportunities.length >= SYNC_BATCH_SIZE;
    for (const opp of opportunities) {
      try {
        await applyOpportunity(db, opp, settings, opts, report);
      } catch (error) {
        report.errors.push(`Opportunity ${opp.Id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const last = opportunities.at(-1)?.LastModifiedDate;
    if (last) await setMeta(db, "salesforce_watermark", new Date(last).toISOString());
  } catch (error) {
    report.errors.push(`Import: ${error instanceof Error ? error.message : String(error)}`);
  }

  for (const [label, step] of [
    ["Release", () => releaseByMilestone(db, api, settings, report)],
    ["Tasks", () => deliverOutbox(db, api, report)],
    ["Balances", () => pushAccountBalances(db, api, opts, settings, report)],
  ] as const) {
    try {
      await step();
    } catch (error) {
      report.errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  report.finishedAt = new Date().toISOString();
  await setMeta(db, "salesforce_last_report", JSON.stringify(report));
  return report;
}
