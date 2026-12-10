import type { DB } from "@/lib/db";
import { inWriteTransaction, nowIso } from "@/lib/db";
import { DEFAULT_SETTINGS, programSettingsSchema, type ProgramSettings } from "./settings";
import { writeAudit, type Actor } from "./audit";
import { DomainError } from "./errors";

export async function getSettings(db: DB): Promise<ProgramSettings> {
  const row = await db.get<{ value: string }>("SELECT value FROM program_settings WHERE id = 1");
  if (!row) return DEFAULT_SETTINGS;
  const parsed = programSettingsSchema.safeParse(JSON.parse(row.value));
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}

export async function getSettingsMeta(db: DB) {
  return db.get<{ updatedAt: string; updatedBy: string | null }>(
    "SELECT updated_at AS updatedAt, updated_by AS updatedBy FROM program_settings WHERE id = 1",
  );
}

export async function saveSettings(db: DB, next: unknown, actor: Actor, reason: string) {
  const parsed = programSettingsSchema.safeParse(next);
  if (!parsed.success) {
    throw new DomainError("invalid_input", parsed.error.issues[0]?.message ?? "Settings are not valid.");
  }
  const tiers = [...parsed.data.tiers].sort((a, b) => a.threshold - b.threshold);
  if (tiers[0].threshold !== 0) throw new DomainError("invalid_input", "The entry tier must start at 0 points.");
  if (new Set(tiers.map((t) => t.threshold)).size !== tiers.length) {
    throw new DomainError("invalid_input", "Each tier needs a different threshold.");
  }
  if (!reason.trim()) throw new DomainError("reason_required", "Describe why the settings are changing.");

  return inWriteTransaction(db, async () => {
    const before = await getSettings(db);
    await db.run(
      `INSERT INTO program_settings (id, value, updated_at, updated_by) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      JSON.stringify(parsed.data),
      nowIso(),
      actor.name,
    );
    await writeAudit(db, {
      actor,
      action: "settings.update",
      entityType: "program_settings",
      entityId: "1",
      summary: "Updated program settings",
      reason,
      before,
      after: parsed.data,
    });
    return parsed.data;
  });
}
