import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { isDemoMode } from "@/lib/env";

export async function GET() {
  try {
    await (await getDb()).get("SELECT 1");
    return NextResponse.json({ ok: true, demoMode: isDemoMode(), fundingIntegration: Boolean(process.env.FUNDING_WEBHOOK_SECRET) });
  } catch {
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
