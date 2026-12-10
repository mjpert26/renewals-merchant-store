"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/lib/db";
import { endSession, requireMerchant, startSession, toActor } from "@/lib/auth/session";
import { redeemReward, submitToFulfillment } from "@/lib/domain/redemptions";
import { submitReferral, savePreferences, requestCallback, dismiss } from "@/lib/domain/engagement";
import { toActionError, type ActionResult, DomainError } from "@/lib/domain/errors";
import { isDemoMode } from "@/lib/env";
import { sessionConfigError } from "@/lib/auth/token";
import { enqueueBalanceReviewTask } from "@/lib/domain/crm-outbox";
import { deliverCrmTasksSoon } from "@/lib/integrations/salesforce/deliver";

export async function signInAsDemoUser(userId: string): Promise<ActionResult> {
  if (!isDemoMode()) return { ok: false, code: "forbidden", error: "Demo sign-in is disabled." };
  const configError = sessionConfigError();
  if (configError) return { ok: false, code: "unexpected", error: configError };
  try {
    await startSession(userId);
  } catch (error) {
    return toActionError(error);
  }
  const role = (await (await getDb()).get<{ role: string }>("SELECT role FROM users WHERE id = ?", userId))!.role;
  redirect(role === "admin" ? "/admin" : "/");
}

export async function signOut() {
  await endSession();
  redirect("/login");
}

export async function redeemAction(input: unknown): Promise<ActionResult<{ redemptionId: string; reference: string; duplicate: boolean }>> {
  try {
    const user = await requireMerchant();
    const db = await getDb();
    // merchantId always comes from the session, never from the client.
    const { redemption, duplicate } = await redeemReward(db, user.merchantId, input, toActor(user));
    if (!duplicate) {
      await submitToFulfillment(db, redemption.id);
      deliverCrmTasksSoon();
    }
    revalidatePath("/", "layout");
    return { ok: true, data: { redemptionId: redemption.id, reference: redemption.reference, duplicate } };
  } catch (error) {
    return toActionError(error);
  }
}

/** "Check my balance": asks the client's rep to review their rewards balance (one request per day). */
export async function requestBalanceReviewAction(): Promise<ActionResult<{ alreadyRequested: boolean }>> {
  try {
    const user = await requireMerchant();
    const { duplicate } = await enqueueBalanceReviewTask(await getDb(), user.merchantId);
    if (!duplicate) deliverCrmTasksSoon();
    return { ok: true, data: { alreadyRequested: duplicate } };
  } catch (error) {
    return toActionError(error);
  }
}

export async function submitReferralAction(input: unknown): Promise<ActionResult<{ businessName: string }>> {
  try {
    const user = await requireMerchant();
    const referral = await submitReferral(await getDb(), user.merchantId, input, toActor(user));
    revalidatePath("/referrals");
    return { ok: true, data: { businessName: referral.businessName } };
  } catch (error) {
    return toActionError(error);
  }
}

export async function savePreferencesAction(input: unknown): Promise<ActionResult> {
  try {
    const user = await requireMerchant();
    await savePreferences(await getDb(), user.merchantId, input);
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}

export async function requestCallbackAction(input: unknown): Promise<ActionResult<{ preferredTime: string }>> {
  try {
    const user = await requireMerchant();
    const request = await requestCallback(await getDb(), user.merchantId, input);
    return { ok: true, data: { preferredTime: request.preferredTime } };
  } catch (error) {
    return toActionError(error);
  }
}

const DISMISSIBLE = /^[a-z0-9_:-]{1,60}$/;

export async function dismissNoticeAction(key: string): Promise<ActionResult> {
  try {
    const user = await requireMerchant();
    if (!DISMISSIBLE.test(key)) throw new DomainError("invalid_input", "Unknown notice.");
    await dismiss(await getDb(), user.merchantId, key);
    revalidatePath("/");
    return { ok: true, data: undefined };
  } catch (error) {
    return toActionError(error);
  }
}
