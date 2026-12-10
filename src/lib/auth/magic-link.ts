import { createHash, randomBytes } from "node:crypto";
import type { DB } from "@/lib/db";
import { inWriteTransaction, newId } from "@/lib/db";
import { DomainError } from "@/lib/domain/errors";

/**
 * Passwordless sign-in links. A link carries a random 256-bit token; only its
 * SHA-256 hash is stored. Links expire after LINK_TTL_MINUTES and work once.
 */

export const LINK_TTL_MINUTES = 15;
export const MAX_LINKS_PER_HOUR = 5;

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function normalizeLoginEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/**
 * Creates a sign-in token for the account with this email. Returns null when
 * no account matches; callers must not reveal that to the visitor.
 */
export async function createLoginToken(
  db: DB,
  email: string,
  now = new Date(),
): Promise<{ token: string; userId: string; name: string; expiresAt: string } | null> {
  return inWriteTransaction(db, async () => {
    const user = await db.get<{ id: string; name: string }>("SELECT id, name FROM users WHERE email = ?", email);
    if (!user) return null;
    const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
    const { n } = (await db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM login_tokens WHERE user_id = ? AND created_at >= ?",
      user.id,
      hourAgo,
    ))!;
    if (n >= MAX_LINKS_PER_HOUR) {
      throw new DomainError("rate_limited", "Too many sign-in links were requested. Please wait a few minutes and try again.");
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + LINK_TTL_MINUTES * 60_000).toISOString();
    await db.run(
      "INSERT INTO login_tokens (id, token_hash, user_id, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
      newId("lt"),
      hashToken(token),
      user.id,
      expiresAt,
      now.toISOString(),
    );
    return { token, userId: user.id, name: user.name, expiresAt };
  });
}

type TokenRow = { id: string; user_id: string; expires_at: string; used_at: string | null; name: string };

async function findToken(db: DB, token: string): Promise<TokenRow | undefined> {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return undefined;
  return db.get<TokenRow>(
    "SELECT t.id, t.user_id, t.expires_at, t.used_at, u.name FROM login_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?",
    hashToken(token),
  );
}

/** Looks at a token without using it, so the confirmation page can greet the user. */
export async function inspectLoginToken(
  db: DB,
  token: string,
  now = new Date(),
): Promise<{ state: "valid"; name: string } | { state: "invalid" | "expired" | "used" }> {
  const row = await findToken(db, token);
  if (!row) return { state: "invalid" };
  if (row.used_at) return { state: "used" };
  if (row.expires_at < now.toISOString()) return { state: "expired" };
  return { state: "valid", name: row.name };
}

/** Uses a token once and returns its user. Any failure gives the same message. */
export async function consumeLoginToken(db: DB, token: string, now = new Date()): Promise<string> {
  return inWriteTransaction(db, async () => {
    const row = await findToken(db, token);
    if (!row || row.used_at || row.expires_at < now.toISOString()) {
      throw new DomainError("unauthenticated", "This sign-in link is no longer valid. Request a new one.");
    }
    const result = await db.run("UPDATE login_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL", now.toISOString(), row.id);
    if (result.changes === 0) throw new DomainError("unauthenticated", "This sign-in link is no longer valid. Request a new one.");
    return row.user_id;
  });
}
