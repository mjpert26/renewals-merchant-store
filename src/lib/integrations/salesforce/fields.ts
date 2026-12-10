/**
 * Salesforce objects and fields used by the rewards sync.
 *
 * Every API name below was checked against the production org (Opportunity,
 * Account, Contact and TaskStatus metadata) while building IS-16986. Do not
 * add a field here without confirming it exists in the org.
 */

/** Opportunity stage for a funded deal. */
export const FUNDED_STAGE = "Funded";

/** Paid-in milestone checkboxes on Opportunity, keyed by percent. */
export const PAID_IN_FIELDS: Record<number, string> = {
  10: "Ten_Paid_In__c",
  20: "Twenty_Paid_In__c",
  30: "Thirty_Paid_In__c",
  40: "Fourty_Paid_in__c",
  50: "Fifty_Paid_in__c",
  60: "Sixty_Paid_in__c",
  70: "Seventy_Paid_in__c",
  80: "Eighty_Paid_in__c",
  90: "Ninety_Paid_in__c",
  100: "OneHundred_Paid_in__c",
};

/** Default open status for Tasks (TaskStatus "Open" is the org default). */
export const TASK_OPEN_STATUS = "Open";

export interface SfUserRef {
  Name: string | null;
  Email: string | null;
}

export interface SfAccountRef {
  Name: string | null;
  OwnerId: string | null;
  Owner: SfUserRef | null;
  Phone: string | null;
  BillingCity: string | null;
  BillingState: string | null;
  Industry: string | null;
}

export interface SfContactRef {
  Email: string | null;
  FirstName: string | null;
  LastName: string | null;
  Phone: string | null;
}

/** A funded Opportunity as returned by fundedOpportunitiesQuery. */
export interface SfFundedOpportunity {
  Id: string;
  AccountId: string | null;
  Type: string | null;
  LastModifiedDate: string;
  /** Funded date (YYYY-MM-DD). */
  csbs__Funded_Date__c: string | null;
  csbs__Funded_Date_Time__c: string | null;
  /** Funded amount. `Amount` is often 0 on funded deals, so it is only a fallback. */
  csbs__Funded__c: number | null;
  Amount: number | null;
  /** Gross commission. */
  csbs__Commission_Amount__c: number | null;
  /** Net commission. */
  Net_Commission__c: number | null;
  Commission_Recieved__c: boolean | null;
  csbs__Previous_Funding__c: string | null;
  Renewal_Dedupe_Key__c: string | null;
  Account: SfAccountRef | null;
  /** Business owner contact on the deal. */
  csbs__Owner__r: SfContactRef | null;
  [field: string]: unknown;
}

export const FUNDED_OPPORTUNITY_FIELDS = [
  "Id",
  "AccountId",
  "Type",
  "LastModifiedDate",
  "csbs__Funded_Date__c",
  "csbs__Funded_Date_Time__c",
  "csbs__Funded__c",
  "Amount",
  "csbs__Commission_Amount__c",
  "Net_Commission__c",
  "Commission_Recieved__c",
  "csbs__Previous_Funding__c",
  "Renewal_Dedupe_Key__c",
  "Account.Name",
  "Account.OwnerId",
  "Account.Owner.Name",
  "Account.Owner.Email",
  "Account.Phone",
  "Account.BillingCity",
  "Account.BillingState",
  "Account.Industry",
  "csbs__Owner__r.Email",
  "csbs__Owner__r.FirstName",
  "csbs__Owner__r.LastName",
  "csbs__Owner__r.Phone",
];

/** Escapes a value for use inside single quotes in SOQL. */
export function soqlString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Salesforce record IDs are 15 or 18 alphanumeric characters. */
export function isSalesforceId(value: string): boolean {
  return /^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/.test(value);
}

/** Salesforce custom field API names (used for configurable fields read from the environment). */
export function isCustomFieldName(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]*__c$/.test(value);
}

function soqlDate(iso: string): string {
  const date = iso.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid date: ${iso}`);
  return date;
}

function soqlDateTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid timestamp: ${iso}`);
  return parsed.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export const SYNC_BATCH_SIZE = 2000;

/** Funded deals changed since `modifiedSince` and funded on or after `fundedOnOrAfter`. */
export function fundedOpportunitiesQuery(opts: {
  modifiedSince: string;
  fundedOnOrAfter: string;
  requireCommissionReceived: boolean;
  referredByField?: string | null;
}): string {
  const fields = [...FUNDED_OPPORTUNITY_FIELDS];
  if (opts.referredByField) {
    if (!isCustomFieldName(opts.referredByField)) throw new Error("Invalid referred-by field name.");
    fields.push(opts.referredByField);
  }
  const where = [
    `StageName = ${soqlString(FUNDED_STAGE)}`,
    `csbs__Funded_Date__c >= ${soqlDate(opts.fundedOnOrAfter)}`,
    `LastModifiedDate >= ${soqlDateTime(opts.modifiedSince)}`,
    "AccountId != null",
  ];
  if (opts.requireCommissionReceived) where.push("Commission_Recieved__c = true");
  return `SELECT ${fields.join(", ")} FROM Opportunity WHERE ${where.join(" AND ")} ORDER BY LastModifiedDate ASC, Id ASC LIMIT ${SYNC_BATCH_SIZE}`;
}

/** Paid-in milestone flags for the given deals. */
export function paidInQuery(opportunityIds: string[], percent: number): string {
  const field = PAID_IN_FIELDS[percent];
  if (!field) throw new Error(`No paid-in field for ${percent}%.`);
  const ids = opportunityIds.filter(isSalesforceId);
  if (ids.length === 0) throw new Error("No valid opportunity IDs.");
  return `SELECT Id, ${field} FROM Opportunity WHERE Id IN (${ids.map(soqlString).join(", ")})`;
}

/** Current owner (assigned rep) of an Account. */
export function accountOwnerQuery(accountId: string): string {
  if (!isSalesforceId(accountId)) throw new Error("Invalid account ID.");
  return `SELECT Id, OwnerId FROM Account WHERE Id = ${soqlString(accountId)}`;
}

// ----- Pure mapping helpers -----

export type DealType = "initial" | "renewal";

/**
 * Initial vs renewal. Salesforce marks renewals through the Type picklist
 * ("Renewal", "Renewal - HELOC", ...) or the Previous Funding link. About a
 * quarter of funded deals have no Type; for those, a prior funding on the
 * same account makes it a renewal.
 */
export function dealTypeFor(opp: Pick<SfFundedOpportunity, "Type" | "csbs__Previous_Funding__c">, hasPriorFunding: boolean): DealType {
  if (opp.csbs__Previous_Funding__c) return "renewal";
  if (opp.Type) return /renewal/i.test(opp.Type) ? "renewal" : "initial";
  return hasPriorFunding ? "renewal" : "initial";
}

export function fundedAmountCents(opp: Pick<SfFundedOpportunity, "csbs__Funded__c" | "Amount">): number {
  const amount = opp.csbs__Funded__c && opp.csbs__Funded__c > 0 ? opp.csbs__Funded__c : (opp.Amount ?? 0);
  return Math.round(Math.max(0, amount) * 100);
}

export function commissionCents(
  opp: Pick<SfFundedOpportunity, "csbs__Commission_Amount__c" | "Net_Commission__c">,
  measure: "net" | "gross",
): number {
  const value = measure === "net" ? opp.Net_Commission__c : opp.csbs__Commission_Amount__c;
  return Math.round(Math.max(0, value ?? 0) * 100);
}

/** Funded timestamp: the date/time field when present, otherwise midday UTC on the funded date. */
export function fundedAtIso(opp: Pick<SfFundedOpportunity, "csbs__Funded_Date_Time__c" | "csbs__Funded_Date__c">): string | null {
  if (opp.csbs__Funded_Date_Time__c) {
    const parsed = new Date(opp.csbs__Funded_Date_Time__c);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  if (opp.csbs__Funded_Date__c && /^\d{4}-\d{2}-\d{2}$/.test(opp.csbs__Funded_Date__c)) {
    return `${opp.csbs__Funded_Date__c}T12:00:00.000Z`;
  }
  return null;
}

export function normalizeEmail(email: string | null | undefined): string | null {
  const value = email?.trim().toLowerCase();
  return value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
}
