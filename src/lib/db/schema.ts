// Database schema. Written for SQLite; postgresSchemaSql() derives the
// Postgres (Supabase) version from it.
//
// The ledger (ledger_entries) is the source of truth. point_accounts is a
// projection that is updated in the same transaction as every ledger write and
// carries CHECK constraints so that a spendable balance can never go negative,
// even if application code has a bug. Idempotency keys are UNIQUE so retried
// imports, webhook deliveries and double-submitted forms cannot double-post.

export const SCHEMA_VERSION = 2;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS merchants (
  id TEXT PRIMARY KEY,
  business_name TEXT NOT NULL,
  owner_first_name TEXT NOT NULL,
  owner_last_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  industry TEXT NOT NULL,
  member_since TEXT NOT NULL,
  referral_code TEXT NOT NULL UNIQUE,
  account_manager TEXT NOT NULL,
  external_ref TEXT UNIQUE,
  rep_email TEXT,
  first_funded_at TEXT,
  crm_synced_at TEXT,
  crm_pushed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('merchant', 'admin')),
  title TEXT,
  merchant_id TEXT REFERENCES merchants(id),
  CHECK ((role = 'merchant' AND merchant_id IS NOT NULL) OR (role = 'admin' AND merchant_id IS NULL))
);

CREATE TABLE IF NOT EXISTS point_accounts (
  merchant_id TEXT PRIMARY KEY REFERENCES merchants(id),
  available INTEGER NOT NULL DEFAULT 0 CHECK (available >= 0),
  pending INTEGER NOT NULL DEFAULT 0 CHECK (pending >= 0),
  lifetime_earned INTEGER NOT NULL DEFAULT 0,
  redeemed INTEGER NOT NULL DEFAULT 0 CHECK (redeemed >= 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  type TEXT NOT NULL CHECK (type IN ('earn_pending','release','pending_reversal','bonus','redeem','refund','adjustment','expiration')),
  available_delta INTEGER NOT NULL,
  pending_delta INTEGER NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  ref_type TEXT,
  ref_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  reason TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_merchant ON ledger_entries(merchant_id, created_at);

CREATE TABLE IF NOT EXISTS funding_events (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  deal_type TEXT NOT NULL CHECK (deal_type IN ('initial', 'renewal')),
  funded_amount_cents INTEGER NOT NULL CHECK (funded_amount_cents > 0),
  commission_cents INTEGER,
  funded_at TEXT NOT NULL,
  points INTEGER NOT NULL CHECK (points >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'released', 'reversed')),
  released_at TEXT,
  simulated INTEGER NOT NULL DEFAULT 0,
  payload TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (source, external_id)
);

CREATE TABLE IF NOT EXISTS rewards (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  image TEXT NOT NULL,
  min_tier TEXT NOT NULL CHECK (min_tier IN ('silver', 'gold', 'platinum')),
  delivery_method TEXT NOT NULL,
  delivery_estimate TEXT NOT NULL,
  terms TEXT NOT NULL,
  inventory INTEGER CHECK (inventory IS NULL OR inventory >= 0),
  active INTEGER NOT NULL DEFAULT 1,
  featured INTEGER NOT NULL DEFAULT 0,
  option_field TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reward_variants (
  id TEXT PRIMARY KEY,
  reward_id TEXT NOT NULL REFERENCES rewards(id),
  label TEXT NOT NULL,
  points_cost INTEGER NOT NULL CHECK (points_cost > 0),
  value_cents INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS redemptions (
  id TEXT PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  reward_id TEXT NOT NULL REFERENCES rewards(id),
  variant_id TEXT NOT NULL REFERENCES reward_variants(id),
  reward_name TEXT NOT NULL,
  variant_label TEXT NOT NULL,
  reward_image TEXT NOT NULL,
  category TEXT NOT NULL,
  delivery_method TEXT NOT NULL,
  points_cost INTEGER NOT NULL CHECK (points_cost > 0),
  balance_after INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('requested','processing','shipped','fulfilled','canceled','failed')),
  details TEXT NOT NULL,
  fulfillment_provider TEXT NOT NULL,
  fulfillment_note TEXT,
  tracking_info TEXT,
  simulated INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_redemptions_merchant ON redemptions(merchant_id, created_at);

CREATE TABLE IF NOT EXISTS redemption_events (
  id TEXT PRIMARY KEY,
  redemption_id TEXT NOT NULL REFERENCES redemptions(id),
  status TEXT NOT NULL,
  note TEXT,
  actor TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS referrals (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  business_name TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  contact TEXT NOT NULL,
  consent INTEGER NOT NULL CHECK (consent = 1),
  status TEXT NOT NULL CHECK (status IN ('submitted','in_review','funded','not_funded')),
  bonus_points INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS milestones_awarded (
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  code TEXT NOT NULL,
  awarded_at TEXT NOT NULL,
  points INTEGER NOT NULL,
  PRIMARY KEY (merchant_id, code)
);

CREATE TABLE IF NOT EXISTS notification_preferences (
  merchant_id TEXT PRIMARY KEY REFERENCES merchants(id),
  prefs TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS support_requests (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  topic TEXT NOT NULL,
  preferred_time TEXT NOT NULL,
  phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS program_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  actor_name TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  merchant_id TEXT,
  summary TEXT NOT NULL,
  reason TEXT,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

-- Single-use sign-in links. Only a SHA-256 hash of the token is stored.
CREATE TABLE IF NOT EXISTS login_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_tokens_user ON login_tokens(user_id, created_at);

-- Messages to the CRM (Salesforce Tasks). Written in the same transaction as
-- the event that caused them and delivered afterwards, so a CRM outage never
-- loses a claim notification and retries never create duplicates.
CREATE TABLE IF NOT EXISTS crm_outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('reward_claim', 'balance_review')),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  external_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crm_outbox_status ON crm_outbox(status, created_at);

-- Records the sync could not apply automatically and that staff should review
-- (possible duplicate deals, missing contact emails, unknown accounts).
CREATE TABLE IF NOT EXISTS sync_issues (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  merchant_id TEXT REFERENCES merchants(id),
  summary TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  resolution TEXT,
  resolved_by TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (kind, external_id)
);

CREATE TABLE IF NOT EXISTS dismissals (
  merchant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (merchant_id, key)
);
`;

/** Columns added after version 1. Applied to existing databases on open. */
export const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "merchants", column: "rep_email", ddl: "ALTER TABLE merchants ADD COLUMN rep_email TEXT" },
  { table: "merchants", column: "first_funded_at", ddl: "ALTER TABLE merchants ADD COLUMN first_funded_at TEXT" },
  { table: "merchants", column: "crm_synced_at", ddl: "ALTER TABLE merchants ADD COLUMN crm_synced_at TEXT" },
  { table: "merchants", column: "crm_pushed_at", ddl: "ALTER TABLE merchants ADD COLUMN crm_pushed_at TEXT" },
  { table: "funding_events", column: "commission_cents", ddl: "ALTER TABLE funding_events ADD COLUMN commission_cents INTEGER" },
];

const TABLES = [...SCHEMA_SQL.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);

/** Tables ordered by insertion order (rowid in SQLite, seq in Postgres). */
const SEQUENCED_TABLES = ["redemption_events", "audit_log", "ledger_entries"];

function toPostgresDdl(sql: string): string {
  return sql.replace(/\bINTEGER\b/g, "BIGINT").replace(/ADD COLUMN (?!IF NOT EXISTS)/g, "ADD COLUMN IF NOT EXISTS ");
}

/**
 * The Postgres version of the schema. Integers become BIGINT, the tables that
 * are read in insertion order get a seq column, and row level security is
 * enabled on every table with no policies, so the Supabase anon and
 * authenticated roles (the public Data API) can read and write nothing. The
 * app connects as the database owner, which bypasses RLS.
 */
export function postgresSchemaSql(): string {
  return [
    ...ADDED_COLUMNS.map((c) => `DO $$ BEGIN IF to_regclass('${c.table}') IS NOT NULL THEN ${toPostgresDdl(c.ddl)}; END IF; END $$;`),
    toPostgresDdl(SCHEMA_SQL),
    ...SEQUENCED_TABLES.map((t) => `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS seq BIGSERIAL;`),
    ...TABLES.map((t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`),
  ].join("\n");
}
