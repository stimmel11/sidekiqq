import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Tag } from "@/components/ui/Badge";
import { ButtonLink } from "@/components/ui/Button";
import { getDeps } from "@/lib/deps";
import { draftFingerprint } from "@/lib/confirmation";
import { dashboardTimeZone, formatDateTime } from "@/lib/dashboard/format";
import { requireOwnerSession } from "@/lib/dashboard/owner";
import type { Draft } from "@/lib/models";
import { DraftDecision } from "./DraftDecision";

export const metadata: Metadata = { title: "Draft" };
export const dynamic = "force-dynamic";
export const maxDuration = 30;

function Envelope({ draft, tz }: { draft: Draft; tz: string }) {
  const invite = draft.kind === "calendar_invite";
  const rows: [string, string][] = invite
    ? [
        ["Invite", draft.to.join(", ")],
        ["When", draft.when ? `${formatDateTime(draft.when.start, tz)} – ${formatDateTime(draft.when.end, tz)}` : "(no time)"],
        ...(draft.location ? ([["Where", draft.location]] as [string, string][]) : []),
        ...(draft.conference === "meet" ? ([["Video", "Google Meet link added when sent"]] as [string, string][]) : []),
        ...(draft.conference === "zoom" ? ([["Video", "Zoom link added when sent"]] as [string, string][]) : []),
        ["Title", draft.subject || "(no title)"],
      ]
    : [
        ["To", draft.to.join(", ")],
        ...(draft.cc.length ? ([["Cc", draft.cc.join(", ")]] as [string, string][]) : []),
        ["Subject", draft.subject || "(no subject)"],
      ];
  return (
    <dl className="grid grid-cols-[3.75rem_minmax(0,1fr)] sm:grid-cols-[4.5rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-body">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-text-muted">{k}</dt>
          <dd className="break-words font-medium text-text">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Body({ text }: { text: string }) {
  return <div className="whitespace-pre-wrap break-words text-body text-text">{text}</div>;
}

export default async function DraftPage({ params }: { params: Promise<{ id: string }> }) {
  await requireOwnerSession();
  const { id } = await params;
  const deps = getDeps();
  const [draft, tz] = await Promise.all([deps.repos.drafts.get(id), dashboardTimeZone(deps)]);
  if (!draft) notFound();
  const pending = draft.status === "pending";
  const invite = draft.kind === "calendar_invite";
  const approvable = draft.kind === "email" || invite;

  return (
    <article>
      <div className="mb-4">
        <ButtonLink href="/dashboard/drafts" variant="ghost" size="sm" className="-ml-3">
          Back to drafts
        </ButtonLink>
      </div>
      <header className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="break-words font-heading text-h1 text-text">{draft.subject || "(no subject)"}</h1>
          <p className="mt-2 flex flex-wrap items-center gap-2 font-mono text-data text-text-muted">
            <span>drafted {formatDateTime(draft.createdAt, tz)}</span>
            {draft.client && <Tag>{draft.client}</Tag>}
            {!pending && <Tag tone={draft.status === "sent" ? "success" : "neutral"}>{draft.status}</Tag>}
          </p>
        </div>
      </header>

      <div className="rounded-lg border border-line bg-surface">
        <div className="border-b border-line px-5 py-4">
          <Envelope draft={draft} tz={tz} />
        </div>
        <div className="px-5 py-5">
          <Body text={draft.body} />
        </div>
      </div>

      {pending ? (
        <DraftDecision
          id={draft.id}
          confirmation={draftFingerprint(draft)}
          invite={invite}
          approvable={approvable}
          discardBody={
            <p className="text-body text-text-muted">
              {invite
                ? "It stops appearing on your devices. Nothing is sent and nothing is added to your calendar."
                : "It stops appearing on your devices. Nothing is sent, and the copy in Gmail Drafts stays where it is."}
            </p>
          }
          approveBody={
            <div className="flex flex-col gap-4">
              <Envelope draft={draft} tz={tz} />
              <div className="max-h-[40dvh] overflow-y-auto rounded-md border border-line bg-surface-sunken px-4 py-3">
                <Body text={draft.body} />
              </div>
              <p className="text-small text-text-muted">
                {invite
                  ? "This adds the event to your Google Calendar and emails an invitation to every attendee right away. It can't be unsent."
                  : "This sends from your Gmail right away. It can't be unsent."}
              </p>
            </div>
          }
        />
      ) : (
        <p className="mt-6 text-body text-text-muted">
          {draft.status === "sent" ? `${invite ? "Invite sent" : "Sent"} ${formatDateTime(draft.sentAt, tz)}.` : "This draft was discarded. Nothing was sent."}
        </p>
      )}
    </article>
  );
}
