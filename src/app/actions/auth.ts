"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getDb } from "@/lib/db";
import { startSession } from "@/lib/auth/session";
import { sessionConfigError } from "@/lib/auth/token";
import { LINK_TTL_MINUTES, consumeLoginToken, createLoginToken, normalizeLoginEmail } from "@/lib/auth/magic-link";
import { emailConfigured, sendSignInEmail } from "@/lib/auth/email";
import { isDemoMode } from "@/lib/env";
import { DomainError, toActionError, type ActionResult } from "@/lib/domain/errors";

async function appOrigin(): Promise<string> {
  const configured = process.env.APP_URL?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

/**
 * Emails a one-time sign-in link. The response is the same whether or not the
 * email belongs to an account, so the form cannot be used to discover clients.
 * In demo mode without email delivery, the link is returned for display.
 */
export async function requestSignInLinkAction(rawEmail: string): Promise<ActionResult<{ previewLink?: string }>> {
  try {
    const configError = sessionConfigError();
    if (configError) throw new DomainError("not_configured", configError);
    const email = normalizeLoginEmail(rawEmail);
    if (!email) throw new DomainError("invalid_input", "Enter a valid email address.");
    const canEmail = emailConfigured();
    if (!canEmail && !isDemoMode()) {
      throw new DomainError("not_configured", "Email sign-in is not set up yet. Please contact your Big Think Capital rep.");
    }
    const created = await createLoginToken(await getDb(), email);
    if (!created) return { ok: true, data: {} };
    const link = `${await appOrigin()}/login/verify?token=${encodeURIComponent(created.token)}`;
    if (canEmail) {
      await sendSignInEmail(email, created.name, link, LINK_TTL_MINUTES);
      return { ok: true, data: {} };
    }
    return { ok: true, data: { previewLink: link } };
  } catch (error) {
    return toActionError(error);
  }
}

/** Uses the link's token (on an explicit click, so email scanners cannot spend it) and signs in. */
export async function completeSignInAction(token: string): Promise<ActionResult> {
  let role: string;
  try {
    const db = await getDb();
    const userId = await consumeLoginToken(db, token);
    await startSession(userId);
    role = (await db.get<{ role: string }>("SELECT role FROM users WHERE id = ?", userId))!.role;
  } catch (error) {
    return toActionError(error);
  }
  redirect(role === "admin" ? "/admin" : "/");
}
