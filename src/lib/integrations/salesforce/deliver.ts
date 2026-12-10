import "server-only";
import { after } from "next/server";
import { getDb } from "@/lib/db";
import { getSalesforceClient } from "./client";
import { deliverOutbox } from "./sync";

/**
 * Sends queued rep Tasks to Salesforce once the current response has been
 * sent. Anything that fails stays queued for the next scheduled sync.
 */
export function deliverCrmTasksSoon() {
  const client = getSalesforceClient();
  if (!client) return;
  after(async () => {
    try {
      await deliverOutbox(await getDb(), client);
    } catch (error) {
      console.error("Salesforce task delivery failed; it will be retried by the scheduled sync.", error);
    }
  });
}
