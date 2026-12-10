import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrate, openDatabase, type DB } from "@/lib/db";
import { getAccount } from "@/lib/domain/ledger";
import { saveSettings, getSettings } from "@/lib/domain/settings-store";
import { listSyncIssues, resolveSyncIssue } from "@/lib/domain/sync-issues";
import { enqueueBalanceReviewTask, listOutbox } from "@/lib/domain/crm-outbox";
import { redeemReward } from "@/lib/domain/redemptions";
import { getReward } from "@/lib/domain/rewards";
import { DomainError } from "@/lib/domain/errors";
import type { Actor } from "@/lib/domain/audit";
import type { SalesforceApi } from "@/lib/integrations/salesforce/client";
import { runSalesforceSync } from "@/lib/integrations/salesforce/sync";
import {
  commissionCents,
  dealTypeFor,
  fundedAmountCents,
  fundedOpportunitiesQuery,
  paidInQuery,
  soqlString,
  type SfFundedOpportunity,
} from "@/lib/integrations/salesforce/fields";
import { consumeLoginToken, createLoginToken, inspectLoginToken, MAX_LINKS_PER_HOUR } from "@/lib/auth/magic-link";

const STAFF: Actor = { id: "usr_renewals", name: "Renewals Manager" };

function freshDb(): DB {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rewards-sf-test-"));
  return openDatabase(path.join(dir, "test.db"));
}

function useCommission(db: DB, release: "payment_feed" | "paid_in_milestone" = "payment_feed") {
  const settings = getSettings(db);
  saveSettings(
    db,
    {
      ...settings,
      earning: { ...settings.earning, basis: "commission", pointsPerCommissionDollar: 1, commissionMeasure: "net" },
      release: { ...settings.release, rule: release, paidInMilestonePercent: 20 },
    },
    STAFF,
    "Test: earn on commission",
  );
}

const ACCOUNT_A = "001000000000001AAA";
const ACCOUNT_B = "001000000000002AAA";
const OWNER_1 = "005000000000001AAA";

function opp(overrides: Partial<SfFundedOpportunity> & { Id: string }): SfFundedOpportunity {
  return {
    AccountId: ACCOUNT_A,
    Type: "New",
    LastModifiedDate: "2026-12-01T15:00:00.000+0000",
    csbs__Funded_Date__c: "2026-12-01",
    csbs__Funded_Date_Time__c: null,
    csbs__Funded__c: 25000,
    Amount: 0,
    csbs__Commission_Amount__c: 2000,
    Net_Commission__c: 1250,
    Commission_Recieved__c: false,
    csbs__Previous_Funding__c: null,
    Renewal_Dedupe_Key__c: null,
    Account: {
      Name: "Test Bistro LLC",
      OwnerId: OWNER_1,
      Owner: { Name: "Rep One", Email: "rep.one@example.com" },
      Phone: null,
      BillingCity: "Austin",
      BillingState: "TX",
      Industry: "Restaurant",
    },
    csbs__Owner__r: { Email: "Owner@TestBistro.example", FirstName: "Sam", LastName: "Lee", Phone: "555-0100" },
    ...overrides,
  };
}

/** In-memory stand-in for Salesforce that answers the queries the sync makes. */
class FakeSalesforce implements SalesforceApi {
  opportunities: SfFundedOpportunity[] = [];
  paidIn = new Set<string>();
  owners: Record<string, string> = { [ACCOUNT_A]: OWNER_1, [ACCOUNT_B]: OWNER_1 };
  created: { sobject: string; fields: Record<string, unknown> }[] = [];
  updated: { sobject: string; id: string; fields: Record<string, unknown> }[] = [];
  queries: string[] = [];
  failCreate = false;

  async query<T>(soql: string): Promise<T[]> {
    this.queries.push(soql);
    if (soql.includes("FROM Opportunity WHERE StageName")) return this.opportunities as T[];
    if (soql.startsWith("SELECT Id, Twenty_Paid_In__c")) {
      return this.opportunities.map((o) => ({ Id: o.Id, Twenty_Paid_In__c: this.paidIn.has(o.Id) })) as T[];
    }
    const account = soql.match(/FROM Account WHERE Id = '([^']+)'/);
    if (account) return (this.owners[account[1]] ? [{ Id: account[1], OwnerId: this.owners[account[1]] }] : []) as T[];
    throw new Error(`Unexpected query: ${soql}`);
  }

  async create(sobject: string, fields: Record<string, unknown>) {
    if (this.failCreate) throw new Error("Salesforce unavailable");
    this.created.push({ sobject, fields });
    return `00T00000000000${this.created.length}AAA`;
  }

  async update(sobject: string, id: string, fields: Record<string, unknown>) {
    this.updated.push({ sobject, id, fields });
  }
}

const NOW = new Date("2026-12-01T00:00:00Z");

describe("Salesforce field mapping", () => {
  it("classifies renewals by Type, Previous Funding, or account history", () => {
    expect(dealTypeFor({ Type: "Renewal", csbs__Previous_Funding__c: null }, false)).toBe("renewal");
    expect(dealTypeFor({ Type: "Renewal - HELOC", csbs__Previous_Funding__c: null }, false)).toBe("renewal");
    expect(dealTypeFor({ Type: "New", csbs__Previous_Funding__c: null }, true)).toBe("initial");
    expect(dealTypeFor({ Type: "New", csbs__Previous_Funding__c: "006x" }, false)).toBe("renewal");
    expect(dealTypeFor({ Type: null, csbs__Previous_Funding__c: null }, true)).toBe("renewal");
    expect(dealTypeFor({ Type: null, csbs__Previous_Funding__c: null }, false)).toBe("initial");
  });

  it("uses csbs__Funded__c and falls back to Amount, and reads net or gross commission", () => {
    expect(fundedAmountCents({ csbs__Funded__c: 90000, Amount: 0 })).toBe(9_000_000);
    expect(fundedAmountCents({ csbs__Funded__c: null, Amount: 5000 })).toBe(500_000);
    expect(commissionCents({ csbs__Commission_Amount__c: 1930, Net_Commission__c: 450 }, "net")).toBe(45_000);
    expect(commissionCents({ csbs__Commission_Amount__c: 1930, Net_Commission__c: 450 }, "gross")).toBe(193_000);
  });

  it("builds safe queries", () => {
    const soql = fundedOpportunitiesQuery({
      modifiedSince: "2026-12-01T00:00:00.000Z",
      fundedOnOrAfter: "2026-11-01",
      requireCommissionReceived: true,
    });
    expect(soql).toContain("StageName = 'Funded'");
    expect(soql).toContain("csbs__Funded_Date__c >= 2026-11-01");
    expect(soql).toContain("LastModifiedDate >= 2026-12-01T00:00:00Z");
    expect(soql).toContain("Commission_Recieved__c = true");
    expect(soqlString("O'Brien\\")).toBe("'O\\'Brien\\\\'");
    expect(() => paidInQuery(["006' OR Id != '"], 20)).toThrow();
    expect(() => fundedOpportunitiesQuery({ modifiedSince: "x", fundedOnOrAfter: "2026-01-01", requireCommissionReceived: false })).toThrow();
    expect(() =>
      fundedOpportunitiesQuery({ modifiedSince: NOW.toISOString(), fundedOnOrAfter: "2026-01-01", requireCommissionReceived: false, referredByField: "Id, Name" }),
    ).toThrow();
  });
});

describe("Salesforce sync", () => {
  it("imports a funded deal once: merchant, sign-in, rep and commission-based pending points", async () => {
    const db = freshDb();
    useCommission(db);
    const sf = new FakeSalesforce();
    sf.opportunities = [opp({ Id: "006000000000001AAA" })];

    const first = await runSalesforceSync(db, sf, { fundedOnOrAfter: "2026-11-01", now: NOW });
    expect(first.errors).toEqual([]);
    expect(first.fundingsRecorded).toBe(1);
    expect(first.merchantsCreated).toBe(1);

    const merchant = db.prepare("SELECT * FROM merchants WHERE external_ref = ?").get(ACCOUNT_A) as Record<string, string>;
    expect(merchant.business_name).toBe("Test Bistro LLC");
    expect(merchant.account_manager).toBe("Rep One");
    expect(merchant.email).toBe("owner@testbistro.example");
    expect(db.prepare("SELECT role FROM users WHERE email = ?").get("owner@testbistro.example")).toEqual({ role: "merchant" });
    // $1,250 net commission at 1 point per dollar.
    expect(getAccount(db, merchant.id).pending).toBe(1250);

    const second = await runSalesforceSync(db, sf, { now: NOW });
    expect(second.fundingsRecorded).toBe(0);
    expect(second.fundingsAlreadyRecorded).toBe(1);
    expect(getAccount(db, merchant.id).pending).toBe(1250);
  });

  it("follows rep changes on later syncs", async () => {
    const db = freshDb();
    const sf = new FakeSalesforce();
    sf.opportunities = [opp({ Id: "006000000000001AAA" })];
    await runSalesforceSync(db, sf, { fundedOnOrAfter: "2026-11-01", now: NOW });
    sf.opportunities = [opp({ Id: "006000000000001AAA", Account: { ...opp({ Id: "x" }).Account!, Owner: { Name: "Rep Two", Email: null } } })];
    await runSalesforceSync(db, sf, { now: NOW });
    expect(db.prepare("SELECT account_manager FROM merchants WHERE external_ref = ?").get(ACCOUNT_A)).toEqual({ account_manager: "Rep Two" });
  });

  it("does not import deals funded before the start date", async () => {
    const db = freshDb();
    const sf = new FakeSalesforce();
    await runSalesforceSync(db, sf, { fundedOnOrAfter: "2026-11-15", now: NOW });
    expect(sf.queries[0]).toContain("csbs__Funded_Date__c >= 2026-11-15");
    // The floor is fixed by the first run even if the environment changes.
    await runSalesforceSync(db, sf, { fundedOnOrAfter: "2020-01-01", now: NOW });
    expect(sf.queries.filter((q) => q.includes("StageName")).at(-1)).toContain("csbs__Funded_Date__c >= 2026-11-15");
  });

  it("holds a likely duplicate from another channel until staff decide", async () => {
    const db = freshDb();
    useCommission(db);
    const sf = new FakeSalesforce();
    sf.opportunities = [
      opp({ Id: "006000000000001AAA" }),
      // Same client entered under a second Account through another channel, two days later, same amount.
      opp({ Id: "006000000000002AAA", AccountId: ACCOUNT_B, csbs__Funded_Date__c: "2026-12-03" }),
    ];
    const report = await runSalesforceSync(db, sf, { fundedOnOrAfter: "2026-11-01", now: NOW });
    expect(report.fundingsRecorded).toBe(1);
    expect(report.fundingsHeld).toBe(1);
    const [issue] = listSyncIssues(db, { status: "open" }).filter((i) => i.kind === "possible_duplicate");
    expect(issue.externalId).toBe("006000000000002AAA");
    expect(issue.canAward).toBe(true);

    // Re-running does not award or re-open it.
    const again = await runSalesforceSync(db, sf, { now: NOW });
    expect(again.fundingsHeld).toBe(0);

    const second = db.prepare("SELECT id FROM merchants WHERE external_ref = ?").get(ACCOUNT_B) as { id: string };
    expect(getAccount(db, second.id).pending).toBe(0);
    resolveSyncIssue(db, issue.id, STAFF, { award: true, note: "Confirmed separate deal with the rep" });
    expect(getAccount(db, second.id).pending).toBe(1250);
    expect(() => resolveSyncIssue(db, issue.id, STAFF, { award: true, note: "again" })).toThrow(DomainError);
  });

  it("opens a review item instead of creating a second login for a shared email", async () => {
    const db = freshDb();
    const sf = new FakeSalesforce();
    sf.opportunities = [
      opp({ Id: "006000000000001AAA" }),
      opp({ Id: "006000000000002AAA", AccountId: ACCOUNT_B, csbs__Funded__c: 40000, Account: { ...opp({ Id: "x" }).Account!, Name: "Second Shop" } }),
    ];
    await runSalesforceSync(db, sf, { fundedOnOrAfter: "2026-11-01", now: NOW });
    expect(listSyncIssues(db).some((i) => i.kind === "shared_email" && i.externalId === ACCOUNT_B)).toBe(true);
    expect((db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = ?").get("owner@testbistro.example") as { n: number }).n).toBe(1);
  });

  it("releases pending points when the deal reaches the paid-in milestone", async () => {
    const db = freshDb();
    useCommission(db, "paid_in_milestone");
    const sf = new FakeSalesforce();
    sf.opportunities = [opp({ Id: "006000000000001AAA" })];
    await runSalesforceSync(db, sf, { fundedOnOrAfter: "2026-11-01", now: NOW });
    const merchant = db.prepare("SELECT id FROM merchants WHERE external_ref = ?").get(ACCOUNT_A) as { id: string };
    expect(getAccount(db, merchant.id)).toMatchObject({ pending: 1250, available: 0 });

    sf.paidIn.add("006000000000001AAA");
    const report = await runSalesforceSync(db, sf, { now: NOW });
    expect(report.pointsReleased).toBe(1);
    expect(getAccount(db, merchant.id)).toMatchObject({ pending: 0 });
    expect(getAccount(db, merchant.id).available).toBeGreaterThanOrEqual(1250);
  });

  it("credits the referring client once when a referred-by field is configured", async () => {
    const db = freshDb();
    const sf = new FakeSalesforce();
    sf.opportunities = [opp({ Id: "006000000000001AAA" })];
    await runSalesforceSync(db, sf, { fundedOnOrAfter: "2026-11-01", now: NOW });
    const referrer = db.prepare("SELECT id FROM merchants WHERE external_ref = ?").get(ACCOUNT_A) as { id: string };
    const before = getAccount(db, referrer.id).available;

    sf.opportunities = [
      opp({
        Id: "006000000000003AAA",
        AccountId: ACCOUNT_B,
        csbs__Funded__c: 60000,
        Referred_By__c: ACCOUNT_A,
        Account: { ...opp({ Id: "x" }).Account!, Name: "Referred Co" },
        csbs__Owner__r: { Email: "new@referred.example", FirstName: "Ana", LastName: "Diaz", Phone: null },
      }),
    ];
    const options = { referredByField: "Referred_By__c", now: NOW };
    const report = await runSalesforceSync(db, sf, options);
    await runSalesforceSync(db, sf, options);
    expect(report.referralBonuses).toBe(1);
    expect(getAccount(db, referrer.id).available - before).toBe(getSettings(db).bonuses.referralFunded);
  });

  it("sends queued rep tasks to the current Account owner and retries failures", async () => {
    const db = freshDb();
    const sf = new FakeSalesforce();
    sf.opportunities = [opp({ Id: "006000000000001AAA" })];
    await runSalesforceSync(db, sf, { fundedOnOrAfter: "2026-11-01", now: NOW });
    const merchant = db.prepare("SELECT id FROM merchants WHERE external_ref = ?").get(ACCOUNT_A) as { id: string };

    enqueueBalanceReviewTask(db, merchant.id);
    expect(enqueueBalanceReviewTask(db, merchant.id).duplicate).toBe(true);

    sf.failCreate = true;
    const failed = await runSalesforceSync(db, sf, { now: NOW });
    expect(failed.tasksFailed).toBe(1);
    expect(listOutbox(db)[0]).toMatchObject({ status: "queued", attempts: 1 });

    sf.failCreate = false;
    sf.owners[ACCOUNT_A] = "005000000000009AAA"; // the rep changed
    const sent = await runSalesforceSync(db, sf, { now: NOW });
    expect(sent.tasksSent).toBe(1);
    expect(sf.created).toHaveLength(1);
    expect(sf.created[0]).toMatchObject({
      sobject: "Task",
      fields: { WhatId: ACCOUNT_A, OwnerId: "005000000000009AAA", Status: "Open" },
    });
    expect(listOutbox(db)[0].status).toBe("sent");
  });

  it("writes balance and tier to configured Account fields", async () => {
    const db = freshDb();
    const sf = new FakeSalesforce();
    sf.opportunities = [opp({ Id: "006000000000001AAA" })];
    const accountFields = { available: "Rewards_Available__c", pending: "Rewards_Pending__c", tier: "Rewards_Tier__c" };
    const report = await runSalesforceSync(db, sf, { fundedOnOrAfter: "2026-11-01", accountFields, now: NOW });
    expect(report.accountsUpdated).toBe(1);
    expect(sf.updated[0]).toMatchObject({ sobject: "Account", id: ACCOUNT_A, fields: { Rewards_Tier__c: "Silver" } });
    // Nothing changed, so nothing is pushed again.
    const again = await runSalesforceSync(db, sf, { accountFields, now: NOW });
    expect(again.accountsUpdated).toBe(0);
  });
});

describe("rep tasks for reward claims", () => {
  it("queues a task in the same transaction as the claim", () => {
    const db = freshDb();
    const reward = getReward(db, "rw_digital_prepaid_card")!;
    const variant = reward.variants[0];
    const { redemption } = redeemReward(
      db,
      "mer_coastal",
      {
        rewardId: reward.id,
        variantId: variant.id,
        expectedCost: variant.pointsCost,
        idempotencyKey: "claim-task-test-key",
        details: { deliveryEmail: "jordan@coastalkitchen.example" },
      },
      { id: "usr_jordan", name: "Jordan Reyes" },
    );
    const tasks = listOutbox(db).filter((t) => t.kind === "reward_claim");
    expect(tasks).toHaveLength(1);
    expect(tasks[0].subject).toContain(redemption.reference);
    expect(tasks[0].status).toBe("queued");
  });
});

describe("magic link sign-in", () => {
  it("works once, never reveals unknown emails, and rate limits", () => {
    const db = freshDb();
    expect(createLoginToken(db, "nobody@unknown.example")).toBeNull();

    const link = createLoginToken(db, "jordan@coastalkitchen.example", NOW)!;
    expect(link.userId).toBe("usr_jordan");
    expect(inspectLoginToken(db, link.token, NOW)).toEqual({ state: "valid", name: "Jordan Reyes" });
    expect(consumeLoginToken(db, link.token, NOW)).toBe("usr_jordan");
    expect(inspectLoginToken(db, link.token, NOW).state).toBe("used");
    expect(() => consumeLoginToken(db, link.token, NOW)).toThrow(DomainError);

    const stored = db.prepare("SELECT token_hash FROM login_tokens LIMIT 1").get() as { token_hash: string };
    expect(stored.token_hash).not.toBe(link.token);

    const later = createLoginToken(db, "jordan@coastalkitchen.example", NOW)!;
    const expiredAt = new Date(NOW.getTime() + 16 * 60_000);
    expect(inspectLoginToken(db, later.token, expiredAt).state).toBe("expired");
    expect(() => consumeLoginToken(db, later.token, expiredAt)).toThrow(DomainError);

    for (let i = 2; i < MAX_LINKS_PER_HOUR; i++) createLoginToken(db, "jordan@coastalkitchen.example", NOW);
    expect(() => createLoginToken(db, "jordan@coastalkitchen.example", NOW)).toThrow(/Too many/);
  });
});

describe("schema migration", () => {
  it("adds new columns to an existing database", () => {
    const db = freshDb();
    db.exec("ALTER TABLE merchants DROP COLUMN rep_email");
    db.exec("ALTER TABLE funding_events DROP COLUMN commission_cents");
    migrate(db);
    const merchantColumns = (db.prepare("PRAGMA table_info(merchants)").all() as { name: string }[]).map((c) => c.name);
    const fundingColumns = (db.prepare("PRAGMA table_info(funding_events)").all() as { name: string }[]).map((c) => c.name);
    expect(merchantColumns).toContain("rep_email");
    expect(fundingColumns).toContain("commission_cents");
  });
});
