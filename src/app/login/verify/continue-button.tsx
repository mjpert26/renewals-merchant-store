"use client";

import { useTransition } from "react";
import { toast } from "sonner";
import { completeSignInAction } from "@/app/actions/auth";
import { Button } from "@/components/ui/button";

// Signing in takes an explicit click: email security scanners open links
// automatically and would otherwise use up the one-time token.
export function ContinueButton({ token }: { token: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      className="w-full"
      size="lg"
      loading={pending}
      onClick={() =>
        start(async () => {
          const result = await completeSignInAction(token);
          if (result && !result.ok) toast.error(result.error);
        })
      }
    >
      Continue to Big Think Rewards
    </Button>
  );
}
