import Link from "next/link";
import { getDb } from "@/lib/db";
import { inspectLoginToken } from "@/lib/auth/magic-link";
import { BrandLockup } from "@/components/brand";
import { buttonClasses } from "@/components/ui/button";
import { ContinueButton } from "./continue-button";

export const metadata = { title: "Sign in" };

const MESSAGES = {
  invalid: "This sign-in link isn't valid. Request a new one from the sign-in page.",
  expired: "This sign-in link has expired. Links work for 15 minutes. Request a new one from the sign-in page.",
  used: "This sign-in link was already used. Request a new one from the sign-in page.",
} as const;

export default async function VerifySignInPage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token: raw } = await searchParams;
  const token = typeof raw === "string" ? raw : "";
  const status = await inspectLoginToken(await getDb(), token);

  return (
    <div className="flex min-h-dvh items-center justify-center px-5 py-10">
      <div className="w-full max-w-md">
        <BrandLockup subtitle="Client Rewards" className="mb-10" />
        {status.state === "valid" ? (
          <>
            <h1 className="text-2xl font-semibold tracking-[-0.02em] text-ink">Welcome back, {status.name.split(" ")[0]}</h1>
            <p className="mt-2 text-sm leading-relaxed text-ink-2">Continue to sign in to Big Think Rewards on this device.</p>
            <div className="mt-6">
              <ContinueButton token={token} />
            </div>
          </>
        ) : (
          <>
            <h1 className="text-2xl font-semibold tracking-[-0.02em] text-ink">Sign-in link unavailable</h1>
            <p className="mt-2 text-sm leading-relaxed text-ink-2">{MESSAGES[status.state]}</p>
            <Link href="/login" className={buttonClasses("primary", "md", "mt-6 w-full")}>
              Back to sign in
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
