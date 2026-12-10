"use client";

import { useState, useTransition } from "react";
import { PhoneCall } from "lucide-react";
import { toast } from "sonner";
import { requestBalanceReviewAction } from "@/app/actions/merchant";
import { Button } from "@/components/ui/button";

/** "Check my balance": asks the client's rep to reach out and review their points. */
export function BalanceCheckButton({ repName }: { repName: string }) {
  const [pending, start] = useTransition();
  const [requested, setRequested] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      loading={pending}
      disabled={requested}
      onClick={() =>
        start(async () => {
          const result = await requestBalanceReviewAction();
          if (!result.ok) {
            toast.error(result.error);
            return;
          }
          setRequested(true);
          toast.success(
            result.data.alreadyRequested
              ? `${repName} already has your request from today.`
              : `${repName} will reach out to go over your balance.`,
          );
        })
      }
    >
      {!pending && <PhoneCall className="h-4 w-4" aria-hidden />}
      {requested ? "Request sent" : "Check my balance"}
    </Button>
  );
}
