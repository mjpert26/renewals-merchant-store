import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { verifyBearer } from "@/lib/integrations/funding-source";
import { getSalesforceClient } from "@/lib/integrations/salesforce/client";
import { runSalesforceSync, syncOptionsFromEnv } from "@/lib/integrations/salesforce/sync";

export const maxDuration = 300;

/**
 * GET /api/integrations/salesforce/sync
 * Authorization: Bearer <CRON_SECRET>
 *
 * Called by Vercel Cron (see vercel.json), which sends CRON_SECRET as a
 * bearer token. Runs one idempotent sync pass and returns its report.
 */
export async function GET(request: NextRequest) {
  if (!process.env.CRON_SECRET) {
    return NextResponse.json({ error: "CRON_SECRET is not configured on this environment." }, { status: 503 });
  }
  if (!verifyBearer(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const client = getSalesforceClient();
  if (!client) {
    return NextResponse.json({ error: "Salesforce is not configured on this environment." }, { status: 503 });
  }
  const report = await runSalesforceSync(await getDb(), client, syncOptionsFromEnv());
  return NextResponse.json({ report }, { status: report.errors.length ? 207 : 200 });
}
