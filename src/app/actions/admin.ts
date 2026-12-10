"use server";

import { revalidatePath } from "next/cache";
import { randomUUID } from "node:crypto";
import { getDb, resetDatabase } from "@/lib/db";
import { requireAdmin, toActor } from "@/lib/auth/session";
import { updateRedemptionStatus } from "@/lib/domain/redemptions";
import { adjustPoints } from "@/lib/domain/merchants";
import { recordFundingEvent, releaseFundingEvent, reverseFundingEvent } from "@/lib/domain/funding";
import { saveReward } from "@/lib/domain/rewards";
import { saveSettings } from "@/lib/domain/settings-store";
import { updateReferralStatus, closeSupportRequest } from "@/lib/domain/engagement";
import { awardDueAnniversaries } from "@/lib/domain/milestones";
import { getSettings } from "@/lib/domain/settings-store";
import { inWriteTransaction } from "@/lib/db";
import { writeAudit } from "@/lib/domain/audit";
import { toActionError, type ActionResult, DomainError } from "@/lib/domain/errors";
import type { RedemptionStatus, ReferralStatus } from "@/lib/domain/types";
import { isDemoMode } from "@/lib/env";
import { getSalesforceClient } from "@/lib/integrations/salesforce/client";
import { runSalesforceSync, syncOptionsFromEnv } from "@/lib/integrations/salesforce/sync";
import { deliverCrmTasksSoon } from "@/lib/integrations/salesforce/deliver";
import { resolveSyncIssue } from "@/lib/domain/sync-issues";
import { retryOutboxItem } from "@/lib/domain/crm-outbox";

function refresh() {
  revalidatePath("/", "layout");
}

export async function updateClaimStatusAction(input: {
  redemptionId: string;
  status: RedemptionStatus;
  note?: string;
  trackingInfo?: string;
}): Promise<ActionResult> {
  try {
    const user = await requireAdmin();
    await updateRedemptionStatus(await getDb(), input.redemptionId, input.status, toActor(user), {
      note: input.note,
      trackingInfo: input.trackingInfo,
    });
    refresh();
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}

export async function adjustPointsAction(input: unknown): Promise<ActionResult<{ duplicate: boolean }>> {
  try {
    const user = await requireAdmin();
    const { duplicate } = await adjustPoints(await getDb(), input, toActor(user));
    refresh();
    return { ok: true, data: { duplicate } };
  } catch (error) {
    return toActionError(error);
  }
}

export async function simulateFundingAction(input: {
  merchantId: string;
  externalId: string;
  dealType: "initial" | "renewal";
  fundedAmount: number;
  commission?: number;
}): Promise<ActionResult<{ duplicate: boolean; points: number }>> {
  try {
    const user = await requireAdmin();
    if (!isDemoMode()) throw new DomainError("forbidden", "Simulated funding is only available in demo mode.");
    if (!Number.isFinite(input.fundedAmount) || input.fundedAmount < 1000 || input.fundedAmount > 5_000_000) {
      throw new DomainError("invalid_input", "Enter a funded amount between $1,000 and $5,000,000.");
    }
    const { event, duplicate } = await recordFundingEvent(
      await getDb(),
      {
        source: "simulated",
        externalId: input.externalId.trim() || `SIM-${randomUUID().slice(0, 8).toUpperCase()}`,
        merchantRef: input.merchantId,
        dealType: input.dealType,
        fundedAmountCents: Math.round(input.fundedAmount * 100),
        // The simulator assumes a 5% commission unless one is entered.
        commissionCents: Math.round((input.commission ?? input.fundedAmount * 0.05) * 100),
        fundedAt: new Date().toISOString(),
      },
      { actor: toActor(user) },
    );
    refresh();
    return { ok: true, data: { duplicate, points: event.points } };
  } catch (error) {
    return toActionError(error);
  }
}

export async function releaseFundingAction(fundingEventId: string): Promise<ActionResult> {
  try {
    const user = await requireAdmin();
    await releaseFundingEvent(await getDb(), fundingEventId, toActor(user));
    refresh();
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}

export async function reverseFundingAction(fundingEventId: string, reason: string): Promise<ActionResult> {
  try {
    const user = await requireAdmin();
    await reverseFundingEvent(await getDb(), fundingEventId, toActor(user), reason);
    refresh();
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}

export async function saveRewardAction(rewardId: string | null, input: unknown): Promise<ActionResult<{ id: string; slug: string }>> {
  try {
    const user = await requireAdmin();
    const reward = await saveReward(await getDb(), rewardId, input, toActor(user));
    refresh();
    return { ok: true, data: { id: reward.id, slug: reward.slug } };
  } catch (error) {
    return toActionError(error);
  }
}

export async function saveSettingsAction(settings: unknown, reason: string): Promise<ActionResult> {
  try {
    const user = await requireAdmin();
    await saveSettings(await getDb(), settings, toActor(user), reason);
    refresh();
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}

export async function updateReferralStatusAction(referralId: string, status: ReferralStatus): Promise<ActionResult> {
  try {
    const user = await requireAdmin();
    await updateReferralStatus(await getDb(), referralId, status, toActor(user));
    refresh();
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}

export async function closeSupportRequestAction(id: string): Promise<ActionResult> {
  try {
    const user = await requireAdmin();
    await closeSupportRequest(await getDb(), id, toActor(user));
    refresh();
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}

export async function runDailyJobsAction(): Promise<ActionResult<{ anniversaries: number }>> {
  try {
    const user = await requireAdmin();
    const db = await getDb();
    const anniversaries = await inWriteTransaction(db, async () => {
      const count = await awardDueAnniversaries(db, await getSettings(db));
      await writeAudit(db, {
        actor: toActor(user),
        action: "jobs.daily",
        entityType: "program",
        summary: `Ran daily program jobs: ${count} anniversary bonus${count === 1 ? "" : "es"} awarded`,
      });
      return count;
    });
    refresh();
    return { ok: true, data: { anniversaries } };
  } catch (error) {
    return toActionError(error);
  }
}

/** Restores the demo fixture. Demo mode only; staff only. */
export async function resetDemoDataAction(): Promise<ActionResult> {
  try {
    await requireAdmin();
    if (!isDemoMode()) throw new DomainError("forbidden", "Resetting data is only available in demo mode.");
    await resetDatabase();
    refresh();
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}

// ----- Salesforce integration -----

export async function runSalesforceSyncAction(): Promise<ActionResult<{ summary: string; errors: number }>> {
  try {
    const user = await requireAdmin();
    const client = getSalesforceClient();
    if (!client) throw new DomainError("not_configured", "Salesforce is not connected on this environment.");
    const db = await getDb();
    const report = await runSalesforceSync(db, client, syncOptionsFromEnv());
    await writeAudit(db, {
      actor: toActor(user),
      action: "salesforce.sync",
      entityType: "integration",
      entityId: "salesforce",
      summary: `Ran Salesforce sync: ${report.fundingsRecorded} fundings recorded, ${report.fundingsHeld} held, ${report.tasksSent} tasks sent`,
    });
    refresh();
    return {
      ok: true,
      data: {
        summary: `${report.fetched} deals checked, ${report.fundingsRecorded} new, ${report.fundingsHeld} held for review, ${report.tasksSent} rep tasks sent`,
        errors: report.errors.length,
      },
    };
  } catch (error) {
    return toActionError(error);
  }
}

export async function resolveSyncIssueAction(input: { issueId: string; award: boolean; note: string }): Promise<ActionResult> {
  try {
    const user = await requireAdmin();
    await resolveSyncIssue(await getDb(), input.issueId, toActor(user), { award: input.award, note: input.note });
    refresh();
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}

export async function retryCrmTaskAction(id: string): Promise<ActionResult> {
  try {
    await requireAdmin();
    await retryOutboxItem(await getDb(), id);
    deliverCrmTasksSoon();
    refresh();
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}
