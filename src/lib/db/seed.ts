import type { DB } from "./index";
import { CATALOG, IMAGE_FOR_SLUG } from "./catalog";
import { DEFAULT_SETTINGS } from "@/lib/domain/settings";
import { ensureAccount } from "@/lib/domain/ledger";
import { recordFundingEvent, releaseFundingEvent } from "@/lib/domain/funding";
import { awardMilestone } from "@/lib/domain/milestones";
import { submitReferral, updateReferralStatus, requestCallback } from "@/lib/domain/engagement";
import { redeemReward, updateRedemptionStatus } from "@/lib/domain/redemptions";
import { getReward } from "@/lib/domain/rewards";
import type { Actor } from "@/lib/domain/audit";
import type { RedemptionStatus } from "@/lib/domain/types";

// Demo fixture. Every balance is produced by replaying history through the
// same domain functions the app uses, so the ledger reconciles by construction.
//
// Coastal Kitchen & Co. (the primary demo account) ends with:
//   available 5,250 · pending 3,200 · lifetime earned 7,750 · redeemed 2,500 · Gold

const SYSTEM: Actor = { id: "system", name: "Funding import (demo)" };

// The fixture was written as of this date. Every fixture date is moved forward
// by the whole days elapsed since then, so the demo always reads as current
// (pending points still pending, the anniversary still recent).
const FIXTURE_WRITTEN_AT = Date.parse("2026-10-20T12:00:00.000Z");

function at(iso: string): string {
  const shiftDays = Math.floor((Date.now() - FIXTURE_WRITTEN_AT) / 86_400_000);
  return new Date(Date.parse(iso) + shiftDays * 86_400_000).toISOString();
}
const RENEWALS_MANAGER: Actor = { id: "usr_renewals", name: "Renewals Manager" };

function merchants() {
  return [
  {
    id: "mer_coastal",
    business_name: "Coastal Kitchen & Co.",
    owner_first_name: "Jordan",
    owner_last_name: "Reyes",
    email: "jordan@coastalkitchen.example",
    phone: "(843) 555-0136",
    city: "Charleston",
    state: "SC",
    industry: "Restaurant",
    member_since: at("2025-08-12T15:00:00.000Z"),
    referral_code: "COASTAL-JR",
    account_manager: "Renewals Manager",
    external_ref: "DEMO-ACCT-10482",
  },
  {
    id: "mer_harbor",
    business_name: "Harbor Light Bakery",
    owner_first_name: "Priya",
    owner_last_name: "Natarajan",
    email: "priya@harborlightbakery.example",
    phone: "(207) 555-0191",
    city: "Portland",
    state: "ME",
    industry: "Bakery",
    member_since: at("2026-04-02T14:00:00.000Z"),
    referral_code: "HARBOR-PN",
    account_manager: "Renewals Manager",
    external_ref: "DEMO-ACCT-11207",
  },
  {
    id: "mer_summit",
    business_name: "Summit Ridge Auto Care",
    owner_first_name: "Marcus",
    owner_last_name: "Bell",
    email: "marcus@summitridgeauto.example",
    phone: "(303) 555-0164",
    city: "Denver",
    state: "CO",
    industry: "Auto repair",
    member_since: at("2024-03-18T16:00:00.000Z"),
    referral_code: "SUMMIT-MB",
    account_manager: "Renewals Manager",
    external_ref: "DEMO-ACCT-09315",
  },
  ];
}

const USERS = [
  { id: "usr_jordan", email: "jordan@coastalkitchen.example", name: "Jordan Reyes", role: "merchant", title: "Owner", merchant_id: "mer_coastal" },
  { id: "usr_priya", email: "priya@harborlightbakery.example", name: "Priya Natarajan", role: "merchant", title: "Owner", merchant_id: "mer_harbor" },
  { id: "usr_marcus", email: "marcus@summitridgeauto.example", name: "Marcus Bell", role: "merchant", title: "Owner", merchant_id: "mer_summit" },
  { id: "usr_renewals", email: "renewals.manager@example.com", name: "Renewals Manager", role: "admin", title: "Staff · Renewals", merchant_id: null },
  { id: "usr_marketing", email: "marketing.lead@example.com", name: "Marketing Lead", role: "admin", title: "Staff · Marketing", merchant_id: null },
];

async function seedCatalog(db: DB) {
  const now = new Date().toISOString();
  for (const [index, item] of CATALOG.entries()) {
    const id = `rw_${item.slug.replace(/-/g, "_")}`;
    await db.run(
      `INSERT INTO rewards (id, slug, name, category, tagline, description, image, min_tier, delivery_method, delivery_estimate, terms,
        inventory, active, featured, option_field, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      item.slug,
      item.name,
      item.category,
      item.tagline,
      item.description,
      IMAGE_FOR_SLUG[item.slug],
      item.minTier,
      item.deliveryMethod,
      item.deliveryEstimate,
      item.terms,
      item.inventory,
      item.active === false ? 0 : 1,
      item.featured ? 1 : 0,
      item.optionField ? JSON.stringify(item.optionField) : null,
      index,
      now,
    );
    for (const [vi, v] of item.variants.entries()) {
      await db.run(
        "INSERT INTO reward_variants (id, reward_id, label, points_cost, value_cents, active, sort_order) VALUES (?, ?, ?, ?, ?, 1, ?)",
        `${id}_v${vi + 1}`,
        id,
        v.label,
        v.points,
        v.valueCents ?? null,
        vi,
      );
    }
  }
}

async function fund(db: DB, merchantId: string, externalId: string, dealType: "initial" | "renewal", dollars: number, fundedAt: string) {
  const { event } = await recordFundingEvent(
    db,
    {
      source: "salesforce",
      externalId,
      merchantRef: merchantId,
      dealType,
      fundedAmountCents: dollars * 100,
      fundedAt,
    },
    { actor: SYSTEM, recordedAt: fundedAt },
  );
  return event;
}

/** Moves the timestamps of the most recent claim activity back to a historical date. */
async function backdate(db: DB, redemptionId: string, at: string, opts: { created?: boolean } = {}) {
  const lastEvent = (await db.get<{ id: string }>(
    "SELECT id FROM redemption_events WHERE redemption_id = ? ORDER BY rowid DESC LIMIT 1",
    redemptionId,
  ))!;
  await db.run("UPDATE redemption_events SET created_at = ? WHERE id = ?", at, lastEvent.id);
  await db.run("UPDATE redemptions SET updated_at = ? WHERE id = ?", at, redemptionId);
  await db.run("UPDATE audit_log SET created_at = ? WHERE rowid = (SELECT MAX(rowid) FROM audit_log)", at);
  if (opts.created) {
    await db.run("UPDATE redemptions SET created_at = ? WHERE id = ?", at, redemptionId);
    await db.run(
      "UPDATE ledger_entries SET created_at = ? WHERE ref_type = 'redemption' AND ref_id = ? AND type = 'redeem'",
      at,
      redemptionId,
    );
  }
}

async function backdateReferral(db: DB, referralId: string, at: string) {
  await db.run("UPDATE referrals SET created_at = ?, updated_at = ? WHERE id = ?", at, at, referralId);
  await db.run(
    "UPDATE audit_log SET created_at = ? WHERE entity_type = 'referral' AND entity_id = ? AND action = 'referral.submit'",
    at,
    referralId,
  );
}

async function redeem(
  db: DB,
  merchantId: string,
  actor: Actor,
  slug: string,
  variantIndex: number,
  details: Record<string, unknown>,
  history: [RedemptionStatus, string, string?][],
) {
  const reward = (await getReward(db, slug))!;
  const variant = reward.variants[variantIndex];
  const { redemption } = await redeemReward(
    db,
    merchantId,
    {
      rewardId: reward.id,
      variantId: variant.id,
      idempotencyKey: `seed-${merchantId}-${slug}-${history[0][1]}`,
      expectedCost: variant.pointsCost,
      details,
    },
    actor,
  );
  await db.run(
    "UPDATE redemptions SET fulfillment_note = ? WHERE id = ?",
    `Queued for staff fulfillment: ${reward.name} (${variant.label}).`,
    redemption.id,
  );
  await backdate(db, redemption.id, history[0][1], { created: true });
  for (const [status, at, tracking] of history.slice(1)) {
    await updateRedemptionStatus(db, redemption.id, status, RENEWALS_MANAGER, { trackingInfo: tracking });
    await backdate(db, redemption.id, at);
  }
  return redemption;
}

export async function seedDemoData(db: DB) {
  await db.tx(async () => {
    await db.run(
      "INSERT INTO program_settings (id, value, updated_at, updated_by) VALUES (1, ?, ?, ?)",
      JSON.stringify(DEFAULT_SETTINGS),
      at("2025-07-01T12:00:00.000Z"),
      "Program launch defaults",
    );
    for (const m of merchants()) {
      await db.run(
        `INSERT INTO merchants (id, business_name, owner_first_name, owner_last_name, email, phone, city, state, industry, member_since,
          referral_code, account_manager, external_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        m.id,
        m.business_name,
        m.owner_first_name,
        m.owner_last_name,
        m.email,
        m.phone,
        m.city,
        m.state,
        m.industry,
        m.member_since,
        m.referral_code,
        m.account_manager,
        m.external_ref,
        m.member_since,
      );
      await ensureAccount(db, m.id);
    }
    for (const u of USERS) {
      await db.run(
        "INSERT INTO users (id, email, name, role, title, merchant_id) VALUES (?, ?, ?, ?, ?, ?)",
        u.id,
        u.email,
        u.name,
        u.role,
        u.title,
        u.merchant_id,
      );
    }
    await seedCatalog(db);
    const settings = DEFAULT_SETTINGS;

    // ---- Coastal Kitchen & Co. ----
    const jordan: Actor = { id: "usr_jordan", name: "Jordan Reyes" };
    const c1 = await fund(db, "mer_coastal", "DEMO-FUND-2025-0812", "initial", 60000, at("2025-08-12T15:00:00.000Z"));
    await releaseFundingEvent(db, c1.id, SYSTEM, at("2025-10-14T13:00:00.000Z"));
    const c2 = await fund(db, "mer_coastal", "DEMO-FUND-2026-0120", "renewal", 85000, at("2026-01-20T15:00:00.000Z"));
    await releaseFundingEvent(db, c2.id, SYSTEM, at("2026-03-24T13:00:00.000Z"));
    const c3 = await fund(db, "mer_coastal", "DEMO-FUND-2026-0506", "renewal", 117500, at("2026-05-06T15:00:00.000Z"));
    await redeem(
      db,
      "mer_coastal",
      jordan,
      "digital-prepaid-card",
      0,
      { deliveryEmail: "jordan@coastalkitchen.example" },
      [
        ["requested", at("2026-06-10T17:20:00.000Z")],
        ["fulfilled", at("2026-06-11T14:05:00.000Z")],
      ],
    );
    await releaseFundingEvent(db, c3.id, SYSTEM, at("2026-07-08T13:00:00.000Z"));
    const ref = await submitReferral(
      db,
      "mer_coastal",
      { businessName: "Palmetto Print Shop", ownerName: "Dana Whitaker", contact: "(843) 555-0177", consent: true },
      jordan,
    );
    await backdateReferral(db, ref.id, at("2026-06-02T16:00:00.000Z"));
    await updateReferralStatus(db, ref.id, "funded", RENEWALS_MANAGER, at("2026-07-22T15:30:00.000Z"));
    await awardMilestone(db, "mer_coastal", "anniversary_1", settings, at("2026-08-12T15:00:00.000Z"));
    await redeem(
      db,
      "mer_coastal",
      jordan,
      "branded-welcome-kit",
      0,
      {
        optionValue: "L",
        shippingAddress: {
          recipient: "Jordan Reyes",
          line1: "418 King Street",
          city: "Charleston",
          state: "SC",
          postalCode: "29403",
        },
      },
      [
        ["requested", at("2026-08-20T18:45:00.000Z")],
        ["processing", at("2026-08-21T13:10:00.000Z")],
        ["shipped", at("2026-08-22T20:00:00.000Z"), "UPS 1Z 84V 2E1 03 5521 7790"],
        ["fulfilled", at("2026-08-26T19:30:00.000Z")],
      ],
    );
    await fund(db, "mer_coastal", "DEMO-FUND-2026-0915", "renewal", 160000, at("2026-09-15T15:00:00.000Z"));
    const ref2 = await submitReferral(
      db,
      "mer_coastal",
      { businessName: "Marsh Hen Coffee Roasters", ownerName: "Eli Brooks", contact: "eli@marshhencoffee.com", consent: true },
      jordan,
    );
    await backdateReferral(db, ref2.id, at("2026-10-06T14:00:00.000Z"));
    await db.run("UPDATE referrals SET status = 'in_review', updated_at = ? WHERE id = ?", at("2026-10-09T15:00:00.000Z"), ref2.id);

    // ---- Harbor Light Bakery ----
    const priya: Actor = { id: "usr_priya", name: "Priya Natarajan" };
    const h1 = await fund(db, "mer_harbor", "DEMO-FUND-2026-0402", "initial", 45000, at("2026-04-02T14:00:00.000Z"));
    await releaseFundingEvent(db, h1.id, SYSTEM, at("2026-06-05T13:00:00.000Z"));
    await redeem(
      db,
      "mer_harbor",
      priya,
      "cafe-gift-card",
      0,
      { deliveryEmail: "priya@harborlightbakery.example" },
      [["requested", at("2026-10-18T12:15:00.000Z")]],
    );

    // ---- Summit Ridge Auto Care ----
    const marcus: Actor = { id: "usr_marcus", name: "Marcus Bell" };
    const s1 = await fund(db, "mer_summit", "DEMO-FUND-2024-0318", "initial", 150000, at("2024-03-18T16:00:00.000Z"));
    await releaseFundingEvent(db, s1.id, SYSTEM, at("2024-05-20T13:00:00.000Z"));
    const s2 = await fund(db, "mer_summit", "DEMO-FUND-2024-0916", "renewal", 200000, at("2024-09-16T16:00:00.000Z"));
    await releaseFundingEvent(db, s2.id, SYSTEM, at("2024-11-18T13:00:00.000Z"));
    await awardMilestone(db, "mer_summit", "anniversary_1", settings, at("2025-03-18T16:00:00.000Z"));
    const s3 = await fund(db, "mer_summit", "DEMO-FUND-2025-0414", "renewal", 250000, at("2025-04-14T16:00:00.000Z"));
    await releaseFundingEvent(db, s3.id, SYSTEM, at("2025-06-16T13:00:00.000Z"));
    await redeem(
      db,
      "mer_summit",
      marcus,
      "premium-headphones",
      0,
      {
        optionValue: "Midnight",
        shippingAddress: { recipient: "Marcus Bell", line1: "2250 S Broadway", city: "Denver", state: "CO", postalCode: "80210" },
      },
      [
        ["requested", at("2025-06-30T15:00:00.000Z")],
        ["shipped", at("2025-07-02T18:00:00.000Z"), "FedEx 7781 2240 9913"],
        ["fulfilled", at("2025-07-05T17:00:00.000Z")],
      ],
    );
    await redeem(
      db,
      "mer_summit",
      marcus,
      "dinner-for-two",
      0,
      { deliveryEmail: "marcus@summitridgeauto.example" },
      [
        ["requested", at("2025-12-05T19:00:00.000Z")],
        ["fulfilled", at("2025-12-08T15:00:00.000Z")],
      ],
    );
    await awardMilestone(db, "mer_summit", "anniversary_2", settings, at("2026-03-18T16:00:00.000Z"));
    const s4 = await fund(db, "mer_summit", "DEMO-FUND-2026-0217", "renewal", 180000, at("2026-02-17T16:00:00.000Z"));
    await releaseFundingEvent(db, s4.id, SYSTEM, at("2026-04-20T13:00:00.000Z"));
    await redeem(
      db,
      "mer_summit",
      marcus,
      "smart-watch",
      0,
      {
        optionValue: "Medium/Large",
        shippingAddress: { recipient: "Marcus Bell", line1: "2250 S Broadway", city: "Denver", state: "CO", postalCode: "80210" },
      },
      [
        ["requested", at("2026-10-14T16:40:00.000Z")],
        ["processing", at("2026-10-15T14:00:00.000Z")],
      ],
    );
    await fund(db, "mer_summit", "DEMO-FUND-2026-1002", "renewal", 220000, at("2026-10-02T16:00:00.000Z"));
    await requestCallback(db, "mer_summit", { topic: "Renewal or new funding", preferredTime: "Morning (9–12)", phone: "(303) 555-0164" });

    // The fixture replays past claims through the real redemption flow, which
    // queues rep tasks. These are history, not new requests, so none are sent.
    await db.run("DELETE FROM crm_outbox");
  });
}
