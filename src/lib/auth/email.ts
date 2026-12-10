import "server-only";

/**
 * Transactional email through Resend (https://resend.com). Configure:
 *   RESEND_API_KEY  API key with send access
 *   EMAIL_FROM      verified sender, e.g. "Big Think Rewards <rewards@bigthinkcapital.com>"
 */

export function emailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim() && process.env.EMAIL_FROM?.trim());
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export async function sendSignInEmail(to: string, name: string, link: string, ttlMinutes: number) {
  const firstName = name.split(" ")[0] || "there";
  const text = [
    `Hi ${firstName},`,
    "",
    "Use the link below to sign in to Big Think Rewards. It works once and expires in " + `${ttlMinutes} minutes.`,
    "",
    link,
    "",
    "If you did not ask to sign in, you can ignore this email.",
    "",
    "Big Think Capital",
  ].join("\n");
  const html = `<p>Hi ${escapeHtml(firstName)},</p>
<p>Use the button below to sign in to Big Think Rewards. The link works once and expires in ${ttlMinutes} minutes.</p>
<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 20px;background:#2563ff;color:#ffffff;border-radius:10px;text-decoration:none;font-weight:600">Sign in to Big Think Rewards</a></p>
<p style="color:#5b6b85;font-size:13px">If you did not ask to sign in, you can ignore this email.</p>
<p>Big Think Capital</p>`;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject: "Your Big Think Rewards sign-in link", text, html }),
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`Email delivery failed (${response.status}).`);
  }
}
