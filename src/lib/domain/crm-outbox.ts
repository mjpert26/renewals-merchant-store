import type { DB } from "@/lib/db";
import { newId, nowIso } from "@/lib/db";
import type { Redemption } from "./types";
import { getMerchantSummary } from "./merchants";
import { DomainError } from "./errors";

/**
 * Durable queue of notifications for the CRM (Salesforce Tasks for the
 * assigned rep). Producers write here; the Salesforce sync delivers.
 */

export type CrmOutboxKind = "reward_claim" | "balance_review";
export type CrmOutboxStatus = "queued" | "sent" | "failed";

export const MAX_DELIVERY_ATTEMPTS = 5;

export interface CrmOutboxItem {
  id: string;
  kind: CrmOutboxKind;
  merchantId: string;
  businessName: string;
  subject: string;
  body: string;
  status: CrmOutboxStatus;
  attempts: number;
  lastError: string | null;
  externalId: string | null;
  createdAt: string;
  updatedAt: string;
}

type Row = {
  id: string;
  kind: CrmOutboxKind;
  merchant_id: string;
  business_name: string;
  subject: string;
  body: string;
  status: CrmOutboxStatus;
  attempts: number;
  last_error: string | null;
  external_id: string | null;
  created_at: string;
  updated_at: string;
};

function map(row: Row): CrmOutboxItem {
  return {
    id: row.id,
    kind: row.kind,
    merchantId: row.merchant_id,
    businessName: row.business_name,
    subject: row.subject,
    body: row.body,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    externalId: row.external_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function enqueueCrmTask(
  db: DB,
  input: { kind: CrmOutboxKind; merchantId: string; subject: string; body: string; idempotencyKey: string },
): Promise<{ item: CrmOutboxItem; duplicate: boolean }> {
  const existing = await db.get<{ id: string }>("SELECT id FROM crm_outbox WHERE idempotency_key = ?", input.idempotencyKey);
  if (existing) return { item: (await getOutboxItem(db, existing.id))!, duplicate: true };
  const id = newId("crm");
  const now = nowIso();
  await db.run(
    `INSERT INTO crm_outbox (id, kind, merchant_id, subject, body, status, attempts, idempotency_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)`,
    id,
    input.kind,
    input.merchantId,
    input.subject.slice(0, 255),
    input.body.slice(0, 32000),
    input.idempotencyKey,
    now,
    now,
  );
  return { item: (await getOutboxItem(db, id))!, duplicate: false };
}

export async function getOutboxItem(db: DB, id: string): Promise<CrmOutboxItem | null> {
  const row = await db.get<Row>(
    `SELECT o.*, m.business_name FROM crm_outbox o JOIN merchants m ON m.id = o.merchant_id WHERE o.id = ?`,
    id,
  );
  return row ? map(row) : null;
}

export async function listOutbox(
  db: DB,
  opts: { status?: CrmOutboxStatus; limit?: number } = {},
): Promise<CrmOutboxItem[]> {
  const rows = await db.all<Row>(
    `SELECT o.*, m.business_name FROM crm_outbox o JOIN merchants m ON m.id = o.merchant_id
     WHERE (CAST(? AS TEXT) IS NULL OR o.status = ?) ORDER BY o.created_at DESC LIMIT ?`,
    opts.status ?? null,
    opts.status ?? null,
    opts.limit ?? 50,
  );
  return rows.map(map);
}

export async function pendingOutbox(db: DB, limit = 50): Promise<CrmOutboxItem[]> {
  const rows = await db.all<Row>(
    `SELECT o.*, m.business_name FROM crm_outbox o JOIN merchants m ON m.id = o.merchant_id
     WHERE o.status = 'queued' AND o.attempts < ? ORDER BY o.created_at ASC LIMIT ?`,
    MAX_DELIVERY_ATTEMPTS,
    limit,
  );
  return rows.map(map);
}

export async function markOutboxSent(db: DB, id: string, externalId: string) {
  await db.run(
    "UPDATE crm_outbox SET status = 'sent', external_id = ?, attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ?",
    externalId,
    nowIso(),
    id,
  );
}

export async function markOutboxError(db: DB, id: string, error: string) {
  await db.run(
    `UPDATE crm_outbox SET attempts = attempts + 1, last_error = ?,
       status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'queued' END, updated_at = ? WHERE id = ?`,
    error.slice(0, 500),
    MAX_DELIVERY_ATTEMPTS,
    nowIso(),
    id,
  );
}

/** Puts a failed message back in the queue (staff action). */
export async function retryOutboxItem(db: DB, id: string) {
  const result = await db.run(
    "UPDATE crm_outbox SET status = 'queued', attempts = 0, updated_at = ? WHERE id = ? AND status = 'failed'",
    nowIso(),
    id,
  );
  if (result.changes === 0) throw new DomainError("invalid_transition", "Only failed messages can be retried.");
}

export async function outboxCounts(db: DB): Promise<Record<CrmOutboxStatus, number>> {
  const rows = await db.all<{ status: CrmOutboxStatus; n: number }>(
    "SELECT status, COUNT(*) AS n FROM crm_outbox GROUP BY status",
  );
  const counts: Record<CrmOutboxStatus, number> = { queued: 0, sent: 0, failed: 0 };
  for (const row of rows) counts[row.status] = row.n;
  return counts;
}

function appUrl(path: string): string {
  const base = (process.env.APP_URL ?? "").replace(/\/+$/, "");
  return base ? `${base}${path}` : path;
}

/** Queues the rep Task for a new reward claim. Safe to call more than once per claim. */
export async function enqueueClaimTask(db: DB, redemption: Redemption) {
  const summary = await getMerchantSummary(db, redemption.merchantId);
  return enqueueCrmTask(db, {
    kind: "reward_claim",
    merchantId: redemption.merchantId,
    idempotencyKey: `claim:${redemption.id}`,
    subject: `Rewards claim ${redemption.reference}: ${redemption.rewardName}`,
    body: [
      `${summary.merchant.businessName} claimed a reward in Big Think Rewards.`,
      "",
      `Reward: ${redemption.rewardName} (${redemption.variantLabel})`,
      `Points: ${redemption.pointsCost.toLocaleString("en-US")}`,
      `Claim reference: ${redemption.reference}`,
      "",
      `Fulfill the claim in the rewards admin: ${appUrl("/admin/claims")}`,
    ].join("\n"),
  });
}

/**
 * Queues a "check my balance" Task for the rep. Limited to one per merchant
 * per day so repeated clicks do not flood the rep.
 */
export async function enqueueBalanceReviewTask(db: DB, merchantId: string, now = new Date()) {
  const summary = await getMerchantSummary(db, merchantId);
  const day = now.toISOString().slice(0, 10);
  return enqueueCrmTask(db, {
    kind: "balance_review",
    merchantId,
    idempotencyKey: `balance:${merchantId}:${day}`,
    subject: `Rewards balance check: ${summary.merchant.businessName}`,
    body: [
      `${summary.merchant.businessName} asked for a review of their rewards balance.`,
      "",
      `Available: ${summary.account.available.toLocaleString("en-US")} points`,
      `Pending: ${summary.account.pending.toLocaleString("en-US")} points`,
      `Tier: ${summary.tier.current.name}`,
      "",
      "Please contact the client to walk through their balance and upcoming rewards.",
      `Merchant record: ${appUrl(`/admin/merchants/${merchantId}`)}`,
    ].join("\n"),
  });
}
