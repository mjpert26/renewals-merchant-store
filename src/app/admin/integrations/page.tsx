import { CheckCircle2, CircleAlert, PlugZap } from "lucide-react";
import { requireAdminPage } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { salesforceConfig } from "@/lib/integrations/salesforce/client";
import { lastSyncReport, syncOptionsFromEnv } from "@/lib/integrations/salesforce/sync";
import { emailConfigured } from "@/lib/auth/email";
import { listOutbox, outboxCounts } from "@/lib/domain/crm-outbox";
import { listSyncIssues } from "@/lib/domain/sync-issues";
import { getSettings } from "@/lib/domain/settings-store";
import { Badge, Card, EmptyState, PageHeader, SectionHeader } from "@/components/ui/primitives";
import { DataTable, Td, Th } from "@/components/admin/table";
import { ResolveIssueButtons, RetryTaskButton, RunSyncButton } from "@/components/admin/integration-controls";
import { formatDateTime } from "@/lib/utils";

export const metadata = { title: "Salesforce" };

const ISSUE_LABELS: Record<string, string> = {
  possible_duplicate: "Possible duplicate",
  missing_amount: "Missing amount",
  shared_email: "Shared email",
  missing_email: "No contact email",
  rejected: "Rejected",
};

function Check({ ok, label, detail }: { ok: boolean; label: string; detail: string }) {
  return (
    <li className="flex items-start gap-3 py-3">
      {ok ? (
        <CheckCircle2 className="mt-0.5 h-4.5 w-4.5 shrink-0 text-success" aria-hidden />
      ) : (
        <CircleAlert className="mt-0.5 h-4.5 w-4.5 shrink-0 text-warn" aria-hidden />
      )}
      <div className="min-w-0">
        <p className="text-sm font-semibold text-ink">
          {label} <span className="sr-only">{ok ? "(ready)" : "(not set up)"}</span>
        </p>
        <p className="text-[13px] leading-relaxed text-ink-3">{detail}</p>
      </div>
    </li>
  );
}

export default async function IntegrationsPage() {
  await requireAdminPage();
  const db = await getDb();
  const connected = Boolean(salesforceConfig());
  const opts = syncOptionsFromEnv();
  const settings = await getSettings(db);
  const report = await lastSyncReport(db);
  const counts = await outboxCounts(db);
  const tasks = await listOutbox(db, { limit: 25 });
  const issues = await listSyncIssues(db, { status: "open" });
  const accountFields = Object.values(opts.accountFields ?? {}).filter(Boolean).length;

  return (
    <>
      <PageHeader
        eyebrow="Integrations"
        title="Salesforce"
        description="Funded deals, commission and the assigned rep come from Salesforce. Reward claims and balance checks go back to the rep as Tasks."
        action={<RunSyncButton disabled={!connected} />}
      />

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.1fr_1fr]">
        <Card className="min-w-0 p-5 sm:p-6">
          <SectionHeader title="Setup" />
          <ul className="divide-y divide-line">
            <Check
              ok={connected}
              label="Salesforce connection"
              detail={connected ? "Connected app credentials are configured." : "Set SALESFORCE_LOGIN_URL, SALESFORCE_CLIENT_ID and SALESFORCE_CLIENT_SECRET."}
            />
            <Check
              ok={Boolean(process.env.CRON_SECRET)}
              label="Scheduled sync"
              detail={process.env.CRON_SECRET ? "Vercel Cron runs the sync on the schedule in vercel.json." : "Set CRON_SECRET so Vercel Cron can run the sync."}
            />
            <Check
              ok={emailConfigured()}
              label="Client sign-in email"
              detail={emailConfigured() ? "Magic links are delivered by email." : "Set RESEND_API_KEY and EMAIL_FROM to email sign-in links."}
            />
            <Check
              ok={settings.release.rule === "paid_in_milestone" || Boolean(process.env.FUNDING_WEBHOOK_SECRET)}
              label="Points release"
              detail={
                settings.release.rule === "paid_in_milestone"
                  ? `Released when a deal reaches ${settings.release.paidInMilestonePercent}% paid in (Program settings).`
                  : "Waiting on a payment feed for on-time payment counts. Staff can release points manually meanwhile."
              }
            />
            <Check
              ok={Boolean(opts.referredByField)}
              label="Referral credit"
              detail={opts.referredByField ? `Reads the referrer from ${opts.referredByField}.` : "Needs a Referred By field on Opportunity (SALESFORCE_REFERRED_BY_FIELD)."}
            />
            <Check
              ok={accountFields > 0}
              label="Balance on the Account"
              detail={accountFields ? `${accountFields} Account field(s) receive points and tier.` : "Needs rewards fields on Account (SALESFORCE_ACCOUNT_*_FIELD)."}
            />
          </ul>
        </Card>

        <Card className="min-w-0 p-5 sm:p-6">
          <SectionHeader title="Last sync" />
          {report ? (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
              <dt className="text-ink-3">Finished</dt>
              <dd className="text-ink">{formatDateTime(report.finishedAt)}</dd>
              <dt className="text-ink-3">Deals checked</dt>
              <dd className="text-ink">{report.fetched.toLocaleString()}</dd>
              <dt className="text-ink-3">New fundings</dt>
              <dd className="text-ink">{report.fundingsRecorded.toLocaleString()}</dd>
              <dt className="text-ink-3">Held for review</dt>
              <dd className="text-ink">{report.fundingsHeld.toLocaleString()}</dd>
              <dt className="text-ink-3">Points released</dt>
              <dd className="text-ink">{report.pointsReleased.toLocaleString()}</dd>
              <dt className="text-ink-3">Rep tasks sent</dt>
              <dd className="text-ink">{report.tasksSent.toLocaleString()}</dd>
              {report.errors.length > 0 && (
                <>
                  <dt className="text-ink-3">Errors</dt>
                  <dd className="break-words text-danger">{report.errors.slice(0, 3).join("; ")}</dd>
                </>
              )}
            </dl>
          ) : (
            <EmptyState
              className="py-8"
              icon={<PlugZap className="h-5 w-5" aria-hidden />}
              title="No sync has run yet"
              description={connected ? "Run the first sync to import funded deals." : "Connect Salesforce to start importing funded deals."}
            />
          )}
        </Card>
      </div>

      <section className="mt-10">
        <SectionHeader
          title="Needs review"
          description="Records the sync held back instead of guessing. Possible duplicates earn nothing until someone decides."
        />
        {issues.length ? (
          <DataTable label="Sync issues">
            <thead>
              <tr>
                <Th>Issue</Th>
                <Th>Business</Th>
                <Th>Details</Th>
                <Th>Opened</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {issues.map((issue) => (
                <tr key={issue.id}>
                  <Td>
                    <Badge tone={issue.kind === "possible_duplicate" ? "warn" : "neutral"}>{ISSUE_LABELS[issue.kind] ?? issue.kind}</Badge>
                  </Td>
                  <Td className="whitespace-nowrap">{issue.businessName ?? "—"}</Td>
                  <Td className="max-w-md">
                    <p className="text-ink">{issue.summary}</p>
                    <p className="font-mono text-[11px] text-ink-3">{issue.externalId}</p>
                  </Td>
                  <Td className="whitespace-nowrap">{formatDateTime(issue.createdAt)}</Td>
                  <Td>
                    <ResolveIssueButtons issueId={issue.id} canAward={issue.canAward} label={issue.businessName ?? issue.externalId} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        ) : (
          <Card>
            <EmptyState title="Nothing to review" description="Possible duplicates and records with missing details will appear here." />
          </Card>
        )}
      </section>

      <section className="mt-10">
        <SectionHeader
          title="Rep tasks"
          description={`${counts.queued} queued · ${counts.sent} sent · ${counts.failed} failed. Tasks are assigned to the Account owner at the time they are sent.`}
        />
        {tasks.length ? (
          <DataTable label="Rep tasks">
            <thead>
              <tr>
                <Th>Created</Th>
                <Th>Business</Th>
                <Th>Task</Th>
                <Th>Status</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((task) => (
                <tr key={task.id}>
                  <Td className="whitespace-nowrap">{formatDateTime(task.createdAt)}</Td>
                  <Td className="whitespace-nowrap">{task.businessName}</Td>
                  <Td className="max-w-md">
                    <p className="text-ink">{task.subject}</p>
                    {task.lastError && <p className="text-[12px] text-danger">{task.lastError}</p>}
                  </Td>
                  <Td>
                    <Badge tone={task.status === "sent" ? "success" : task.status === "failed" ? "danger" : "neutral"}>
                      {task.status === "queued" ? (connected ? "Queued" : "Waiting for Salesforce") : task.status === "sent" ? "Sent" : "Failed"}
                    </Badge>
                  </Td>
                  <Td>{task.status === "failed" && <RetryTaskButton id={task.id} />}</Td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        ) : (
          <Card>
            <EmptyState title="No rep tasks yet" description="Reward claims and balance checks create a task for the client's rep." />
          </Card>
        )}
      </section>
    </>
  );
}
