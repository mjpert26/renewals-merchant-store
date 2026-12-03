"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { resetDemoDataAction } from "@/app/actions/admin";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogRoot, DialogTrigger } from "@/components/ui/overlay";

export function ResetDemoButton() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  return (
    <DialogRoot open={open} onOpenChange={(o) => !pending && setOpen(o)}>
      <DialogTrigger asChild>
        <Button variant="ghost">
          <RotateCcw className="h-4 w-4" aria-hidden /> Reset demo data
        </Button>
      </DialogTrigger>
      <DialogContent
        title="Reset demo data?"
        description="Restores every merchant, balance, claim, referral and setting to the original demo fixture. Anything created during this demo is removed."
      >
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={pending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={pending}
            onClick={() =>
              start(async () => {
                const result = await resetDemoDataAction();
                if (result.ok) {
                  toast.success("Demo data restored");
                  setOpen(false);
                  router.refresh();
                } else toast.error(result.error);
              })
            }
          >
            Reset data
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  );
}
