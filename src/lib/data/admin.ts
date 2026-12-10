import "server-only";
import { getDb } from "@/lib/db";
import { reconcileAccount } from "@/lib/domain/ledger";

export async function programMetrics() {
  const db = await getDb();
  const totals = (await db.get<{ merchants: number; available: number; pending: number; lifetime: number; redeemed: number }>(
    "SELECT COUNT(*) AS merchants, COALESCE(SUM(available),0) AS available, COALESCE(SUM(pending),0) AS pending, COALESCE(SUM(lifetime_earned),0) AS lifetime, COALESCE(SUM(redeemed),0) AS redeemed FROM point_accounts",
  ))!;
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const recent = (await db.get<{ n: number; points: number }>(
    "SELECT COUNT(*) AS n, COALESCE(SUM(points_cost),0) AS points FROM redemptions WHERE created_at >= ? AND status NOT IN ('canceled','failed')",
    since,
  ))!;
  const open = await db.all<{ status: string; n: number }>(
    "SELECT status, COUNT(*) AS n FROM redemptions WHERE status IN ('requested','processing','shipped') GROUP BY status",
  );
  const pendingFundings = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM funding_events WHERE status = 'pending'"))!.n;
  const openCallbacks = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM support_requests WHERE status = 'open'"))!.n;
  const openReferrals = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM referrals WHERE status IN ('submitted','in_review')"))!
    .n;
  const merchantIds = (await db.all<{ merchant_id: string }>("SELECT merchant_id FROM point_accounts")).map((r) => r.merchant_id);
  const mismatched: string[] = [];
  for (const id of merchantIds) {
    if (!(await reconcileAccount(db, id)).matches) mismatched.push(id);
  }
  return {
    ...totals,
    redemptions30d: recent.n,
    points30d: recent.points,
    openClaims: Object.fromEntries(open.map((o) => [o.status, o.n])) as Record<string, number>,
    openClaimsTotal: open.reduce((a, b) => a + b.n, 0),
    pendingFundings,
    openCallbacks,
    openReferrals,
    reconciliation: { checked: merchantIds.length, mismatched },
  };
}

export async function merchantNames(): Promise<Record<string, string>> {
  const db = await getDb();
  const rows = await db.all<{ id: string; business_name: string }>("SELECT id, business_name FROM merchants");
  return Object.fromEntries(rows.map((r) => [r.id, r.business_name]));
}
