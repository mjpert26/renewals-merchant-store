import { z } from "zod";
import type { DB } from "@/lib/db";
import { inWriteTransaction, newId } from "@/lib/db";
import type { Merchant, PointAccount } from "./types";
import { getAccount, postEntry } from "./ledger";
import { getSettings } from "./settings-store";
import { tierFor, type TierStatus } from "./settings";
import { writeAudit, type Actor } from "./audit";
import { DomainError } from "./errors";

type MerchantRow = {
  id: string;
  business_name: string;
  owner_first_name: string;
  owner_last_name: string;
  email: string;
  phone: string;
  city: string;
  state: string;
  industry: string;
  member_since: string;
  referral_code: string;
  account_manager: string;
  external_ref: string | null;
};

function mapMerchant(row: MerchantRow): Merchant {
  return {
    id: row.id,
    businessName: row.business_name,
    ownerFirstName: row.owner_first_name,
    ownerLastName: row.owner_last_name,
    email: row.email,
    phone: row.phone,
    city: row.city,
    state: row.state,
    industry: row.industry,
    memberSince: row.member_since,
    referralCode: row.referral_code,
    accountManager: row.account_manager,
    externalRef: row.external_ref,
  };
}

export async function getMerchant(db: DB, id: string): Promise<Merchant | null> {
  const row = await db.get<MerchantRow>("SELECT * FROM merchants WHERE id = ?", id);
  return row ? mapMerchant(row) : null;
}

export interface MerchantSummary {
  merchant: Merchant;
  account: PointAccount;
  tier: TierStatus;
  fundedDeals: number;
  openClaims: number;
}

export async function getMerchantSummary(db: DB, merchantId: string): Promise<MerchantSummary> {
  const merchant = await getMerchant(db, merchantId);
  if (!merchant) throw new DomainError("not_found", "Merchant not found.");
  const account = await getAccount(db, merchantId);
  const settings = await getSettings(db);
  const { deals } = (await db.get<{ deals: number }>(
    "SELECT COUNT(*) AS deals FROM funding_events WHERE merchant_id = ? AND status != 'reversed'",
    merchantId,
  ))!;
  const { open } = (await db.get<{ open: number }>(
    "SELECT COUNT(*) AS open FROM redemptions WHERE merchant_id = ? AND status IN ('requested','processing','shipped')",
    merchantId,
  ))!;
  return { merchant, account, tier: tierFor(account.lifetimeEarned, settings), fundedDeals: deals, openClaims: open };
}

export async function searchMerchants(db: DB, query: string): Promise<MerchantSummary[]> {
  const q = `%${query.trim().toLowerCase()}%`;
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM merchants
     WHERE CAST(? AS TEXT) = '%%' OR lower(business_name) LIKE ? OR lower(owner_first_name || ' ' || owner_last_name) LIKE ?
        OR lower(email) LIKE ? OR lower(COALESCE(external_ref, '')) LIKE ? OR lower(city) LIKE ?
     ORDER BY business_name`,
    q,
    q,
    q,
    q,
    q,
    q,
  );
  const summaries: MerchantSummary[] = [];
  for (const r of rows) summaries.push(await getMerchantSummary(db, r.id));
  return summaries;
}

export const adjustmentSchema = z.object({
  merchantId: z.string().min(1),
  direction: z.enum(["credit", "debit"]),
  points: z.coerce.number().int().min(1, "Enter at least 1 point.").max(100_000, "Adjustments above 100,000 points need a database change request."),
  reason: z.string().trim().min(10, "Describe the reason in at least 10 characters.").max(500),
  idempotencyKey: z.string().min(8).max(100),
});

/** Staff point adjustment. Always audited; debits cannot overdraw the spendable balance. */
export async function adjustPoints(db: DB, raw: unknown, actor: Actor) {
  const parsed = adjustmentSchema.safeParse(raw);
  if (!parsed.success) throw new DomainError("invalid_input", parsed.error.issues[0]?.message ?? "Check the adjustment.");
  const input = parsed.data;
  return inWriteTransaction(db, async () => {
    if (!(await getMerchant(db, input.merchantId))) throw new DomainError("not_found", "Merchant not found.");
    const before = await getAccount(db, input.merchantId);
    const delta = input.direction === "credit" ? input.points : -input.points;
    const { entry, duplicate } = await postEntry(db, {
      merchantId: input.merchantId,
      type: "adjustment",
      availableDelta: delta,
      pendingDelta: 0,
      title: input.direction === "credit" ? "Points added by Big Think Capital" : "Points correction",
      detail: input.reason,
      refType: "adjustment",
      refId: null,
      idempotencyKey: `adjust:${input.idempotencyKey}`,
      reason: input.reason,
      createdBy: actor.id,
    });
    if (!duplicate) {
      await writeAudit(db, {
        actor,
        action: "points.adjust",
        entityType: "ledger_entry",
        entityId: entry.id,
        merchantId: input.merchantId,
        summary: `${delta > 0 ? "Added" : "Removed"} ${Math.abs(delta).toLocaleString()} points`,
        reason: input.reason,
        before,
        after: await getAccount(db, input.merchantId),
      });
    }
    return { entry, duplicate };
  });
}

export function newMerchantId() {
  return newId("mer");
}
