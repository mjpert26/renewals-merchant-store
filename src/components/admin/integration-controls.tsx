"use client";

import { useState, useTransition } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { resolveSyncIssueAction, retryCrmTaskAction, runSalesforceSyncAction } from "@/app/actions/admin";
import { Button } from "@/components/ui/button";
import { Field, Textarea } from "@/components/ui/form";
import { DialogClose, DialogContent, DialogRoot, DialogTrigger } from "@/components/ui/overlay";

export function RunSyncButton({ disabled }: { disabled?: boolean }) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      loading={pending}
      disabled={disabled}
      onClick={() =>
        start(async () => {
          const result = await runSalesforceSyncAction();
          if (!result.ok) toast.error(result.error);
          else if (result.data.errors) toast.warning(`${result.data.summary}. ${result.data.errors} step(s) reported errors.`);
          else toast.success(result.data.summary);
        })
      }
    >
      {!pending && <RefreshCw className="h-4 w-4" aria-hidden />}
      Run sync now
    </Button>
  );
}

export function RetryTaskButton({ id }: { id: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      size="sm"
      variant="outline"
      loading={pending}
      onClick={() =>
        start(async () => {
          const result = await retryCrmTaskAction(id);
          if (result.ok) toast.success("Task queued for delivery again.");
          else toast.error(result.error);
        })
      }
    >
      Retry
    </Button>
  );
}

export function ResolveIssueButtons({ issueId, canAward, label }: { issueId: string; canAward: boolean; label: string }) {
  const [mode, setMode] = useState<"award" | "dismiss" | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const submit = () =>
    start(async () => {
      const result = await resolveSyncIssueAction({ issueId, award: mode === "award", note });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      toast.success(mode === "award" ? "Points recorded." : "Issue dismissed.");
      setMode(null);
      setNote("");
    });

  return (
    <DialogRoot
      open={mode !== null}
      onOpenChange={(open) => {
        if (!open) {
          setMode(null);
          setError(null);
        }
      }}
    >
      <div className="flex flex-wrap justify-end gap-2">
        {canAward && (
          <DialogTrigger asChild>
            <Button size="sm" onClick={() => setMode("award")}>
              Award points
            </Button>
          </DialogTrigger>
        )}
        <DialogTrigger asChild>
          <Button size="sm" variant="outline" onClick={() => setMode("dismiss")}>
            {canAward ? "Not a new deal" : "Mark resolved"}
          </Button>
        </DialogTrigger>
      </div>
      <DialogContent
        title={mode === "award" ? "Award points for this deal?" : "Resolve this issue?"}
        description={
          mode === "award"
            ? `The held funding for ${label} will be recorded and earn pending points as normal.`
            : `No points will be awarded for this record. ${label}`
        }
      >
        <Field label="Note" htmlFor={`note-${issueId}`} error={error ?? undefined} hint="Saved to the audit log.">
          <Textarea id={`note-${issueId}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
        </Field>
        <div className="mt-5 flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="ghost">Cancel</Button>
          </DialogClose>
          <Button onClick={submit} loading={pending}>
            {mode === "award" ? "Award points" : "Resolve"}
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  );
}
