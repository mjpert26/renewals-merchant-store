"use client";

import { useState, useTransition } from "react";
import { MailCheck } from "lucide-react";
import { requestSignInLinkAction } from "@/app/actions/auth";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/form";

export function EmailSignIn({ demo }: { demo: boolean }) {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [previewLink, setPreviewLink] = useState<string | null>(null);
  const [pending, start] = useTransition();

  if (sentTo) {
    return (
      <div className="rounded-2xl border border-line bg-surface/70 p-5" role="status">
        <div className="flex items-start gap-3">
          <MailCheck className="mt-0.5 h-5 w-5 shrink-0 text-brand-ink" aria-hidden />
          <div className="min-w-0">
            <p className="font-semibold text-ink">Check your email</p>
            <p className="mt-1 text-sm leading-relaxed text-ink-2">
              If <span className="font-medium text-ink">{sentTo}</span> belongs to a Big Think Rewards account, a sign-in link is on
              its way. It works once and expires in 15 minutes.
            </p>
            {previewLink && (
              <p className="mt-3 rounded-xl border border-line bg-canvas-raised px-3 py-2.5 text-[13px] text-ink-2">
                Demo mode: email delivery is not set up, so here is the link.{" "}
                <a href={previewLink} className="font-semibold text-brand-ink underline underline-offset-2">
                  Open sign-in link
                </a>
              </p>
            )}
            <button
              type="button"
              className="mt-3 text-[13px] font-medium text-ink-3 underline underline-offset-2 hover:text-ink"
              onClick={() => {
                setSentTo(null);
                setPreviewLink(null);
              }}
            >
              Use a different email
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <form
      className="space-y-3"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        start(async () => {
          const result = await requestSignInLinkAction(email);
          if (!result.ok) {
            setError(result.error);
            return;
          }
          setSentTo(email.trim());
          setPreviewLink(result.data.previewLink ?? null);
        });
      }}
    >
      <Field label="Email address" htmlFor="signin-email" error={error ?? undefined} hint={demo ? "Try jordan@coastalkitchen.example" : undefined}>
        <Input
          id="signin-email"
          type="email"
          autoComplete="email"
          inputMode="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "signin-email-error" : demo ? "signin-email-hint" : undefined}
          placeholder="you@yourbusiness.com"
        />
      </Field>
      <Button type="submit" className="w-full" loading={pending}>
        Email me a sign-in link
      </Button>
    </form>
  );
}
