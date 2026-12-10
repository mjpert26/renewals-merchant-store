import type { DB } from "@/lib/db";
import { inWriteTransaction, newId, nowIso } from "@/lib/db";
import { recordFundingEvent, type FundingEventInput } from "./funding";
import { writeAudit, type Actor } from "./audit";
import { DomainError } from "./errors";

/**
 * Records the CRM sync held back for a person to decide on. Each issue is
 * unique per (kind, externalId), so re-running the sync never duplicates one.
 */

export type SyncIssueKind =
  | "possible_duplicate" // funding looks like a deal already recorded (same business, amount and dates)
  | "missing_amount" // funded deal without a funded amount or date
  | "shared_email" // contact email already belongs to another merchant login
  | "missing_email" // no contact email, so the merchant cannot sign in
  | "rejected"; // the ledger refused the event

export interface SyncIssue {
  id: string;
  kind: SyncIssueKind;
  externalId: string;
  merchantId: string | null;
  businessName: string | null;
  summary: string;
  status: "open" | "resolved";
  resolution: string | null;
  resolvedBy: string | null;
  createdAt: string;
  resolvedAt: string | null;
  /** True when staff can record the held funding anyway. */
  canAward: boolean;
}

type Row = {
  id: string;
  kind: SyncIssueKind;
  external_id: string;
  merchant_id: string | null;
  business_name: string | null;
  summary: string;
  payload: string | null;
  status: "open" | "resolved";
  resolution: string | null;
  resolved_by: string | null;
  created_at: string;
  resolved_at: string | null;
};

function map(row: Row): SyncIssue {
  return {
    id: row.id,
    kind: row.kind,
    externalId: row.external_id,
    merchantId: row.merchant_id,
    businessName: row.business_name,
    summary: row.summary,
    status: row.status,
    resolution: row.resolution,
    resolvedBy: row.resolved_by,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    canAward: row.kind === "possible_duplicate" && row.status === "open" && Boolean(row.payload),
  };
}

/** Opens an issue unless one already exists for (kind, externalId). Returns true when newly opened. */
export async function openSyncIssue(
  db: DB,
  input: { kind: SyncIssueKind; externalId: string; merchantId?: string | null; summary: string; funding?: FundingEventInput },
): Promise<boolean> {
  const result = await db.run(
    `INSERT INTO sync_issues (id, kind, external_id, merchant_id, summary, payload, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?) ON CONFLICT(kind, external_id) DO NOTHING`,
    newId("iss"),
    input.kind,
    input.externalId,
    input.merchantId ?? null,
    input.summary,
    input.funding ? JSON.stringify(input.funding) : null,
    nowIso(),
  );
  return result.changes > 0;
}

export async function hasSyncIssue(
  db: DB,
  kind: SyncIssueKind,
  externalId: string,
): Promise<{ status: "open" | "resolved" } | null> {
  return (
    (await db.get<{ status: "open" | "resolved" }>(
      "SELECT status FROM sync_issues WHERE kind = ? AND external_id = ?",
      kind,
      externalId,
    )) ?? null
  );
}

export async function listSyncIssues(
  db: DB,
  opts: { status?: "open" | "resolved"; limit?: number } = {},
): Promise<SyncIssue[]> {
  const rows = await db.all<Row>(
    `SELECT i.*, m.business_name FROM sync_issues i LEFT JOIN merchants m ON m.id = i.merchant_id
     WHERE (CAST(? AS TEXT) IS NULL OR i.status = ?) ORDER BY i.created_at DESC LIMIT ?`,
    opts.status ?? null,
    opts.status ?? null,
    opts.limit ?? 100,
  );
  return rows.map(map);
}

export async function countOpenSyncIssues(db: DB): Promise<number> {
  return (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sync_issues WHERE status = 'open'"))!.n;
}

/**
 * Resolves an issue. With award = true (possible duplicates only), the held
 * funding is recorded and earns points as normal.
 */
export async function resolveSyncIssue(db: DB, id: string, actor: Actor, opts: { award: boolean; note: string }) {
  const note = opts.note.trim();
  if (!note) throw new DomainError("reason_required", "Add a note explaining the decision.");
  return inWriteTransaction(db, async () => {
    const row = await db.get<Row>("SELECT * FROM sync_issues WHERE id = ?", id);
    if (!row) throw new DomainError("not_found", "Sync issue not found.");
    if (row.status !== "open") throw new DomainError("invalid_transition", "This issue is already resolved.");
    let resolution = `Dismissed: ${note}`;
    if (opts.award) {
      if (row.kind !== "possible_duplicate" || !row.payload) {
        throw new DomainError("invalid_input", "Only held fundings can be awarded.");
      }
      const funding = JSON.parse(row.payload) as FundingEventInput;
      const { event } = await recordFundingEvent(db, funding, { actor });
      resolution = `Awarded ${event.points.toLocaleString("en-US")} pending points: ${note}`;
    }
    await db.run(
      "UPDATE sync_issues SET status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?",
      resolution,
      actor.name,
      nowIso(),
      id,
    );
    await writeAudit(db, {
      actor,
      action: opts.award ? "sync_issue.award" : "sync_issue.dismiss",
      entityType: "sync_issue",
      entityId: id,
      merchantId: row.merchant_id,
      summary: `${opts.award ? "Awarded" : "Dismissed"} sync issue for ${row.external_id}`,
      reason: note,
    });
  });
}
