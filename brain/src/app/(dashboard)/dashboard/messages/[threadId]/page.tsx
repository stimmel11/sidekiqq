import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Tag } from "@/components/ui/Badge";
import { ButtonLink } from "@/components/ui/Button";
import { getDeps } from "@/lib/deps";
import { dashboardTimeZone, formatDateTime, plural } from "@/lib/dashboard/format";
import { loadThreadView } from "@/lib/dashboard/messages";
import { requireOwnerSession } from "@/lib/dashboard/owner";
import { ownerTenantDeps } from "@/lib/tenancy";

export const metadata: Metadata = { title: "Conversation" };
export const dynamic = "force-dynamic";

/**
 * One conversation, read-only (docs/CHANNELS.md §5.2). Message text is untrusted and shown as plain
 * text (no links, no HTML). There is no reply box: SideKiqq can't draft message replies yet (docs/CHANNELS.md §6, build step 4).
 */
export default async function ThreadPage({ params }: { params: Promise<{ threadId: string }> }) {
  await requireOwnerSession();
  const { threadId } = await params;
  const deps = await ownerTenantDeps(getDeps());
  const [view, tz] = await Promise.all([loadThreadView(deps, threadId), dashboardTimeZone(deps)]);
  if (!view) notFound();
  const { thread, messages, olderHidden } = view;

  return (
    <article>
      <div className="mb-4">
        <ButtonLink href="/dashboard/messages" variant="ghost" size="sm" className="-ml-3">
          Back to messages
        </ButtonLink>
      </div>
      <header className="mb-6">
        <h1 className="break-words font-heading text-h1 text-text">{thread.title}</h1>
        <p className="mt-2 flex flex-wrap items-center gap-2 font-mono text-data text-text-muted">
          <span className="break-words">{thread.channel.label}</span>
          <Tag>{thread.channel.kindLabel}</Tag>
          {thread.isGroup && <Tag>Group</Tag>}
          {thread.muted && <Tag>Muted</Tag>}
          {thread.channel.statusLabel && <Tag tone="accent">{thread.channel.statusLabel}</Tag>}
          {thread.client && <Tag>{thread.client}</Tag>}
        </p>
        {thread.muted && <p className="mt-2 text-small text-text-muted">Muted: SideKiqq no longer stores new messages from this conversation.</p>}
      </header>

      {olderHidden > 0 && <p className="mb-3 text-small text-text-muted">{plural(olderHidden, "older message")} not shown.</p>}
      {messages.length === 0 ? (
        <p className="text-body text-text-muted">No messages stored for this conversation (message text is deleted after {deps.repos.channels.limits.retentionDays} days).</p>
      ) : (
        <ol className="flex flex-col gap-3">
          {messages.map((m) => (
            <li
              key={m.id}
              className={
                m.direction === "out"
                  ? "ml-8 rounded-lg border border-line bg-surface-sunken px-4 py-3 sm:ml-16"
                  : "mr-8 rounded-lg border border-line bg-surface px-4 py-3 sm:mr-16"
              }
            >
              <p className="mb-1 flex flex-wrap items-center gap-2 text-small text-text-muted">
                <span className="break-words font-medium text-text">{m.sender}</span>
                <span className="font-mono text-data">{formatDateTime(m.at, tz)}</span>
                {m.voicemail && <Tag>Voicemail</Tag>}
              </p>
              <div className="whitespace-pre-wrap break-words text-body text-text">{m.text}</div>
              {!m.textComplete && <p className="mt-1 text-small text-text-muted">Preview only: the full message may be longer.</p>}
              {m.attachments.length > 0 && (
                <p className="mt-1 flex flex-wrap gap-2 text-small text-text-muted">
                  {m.attachments.map((a, i) => (
                    <Tag key={i}>{a}</Tag>
                  ))}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
      <p className="mt-6 text-small text-text-muted">
        SideKiqq only reads this conversation. It can't draft replies to messages yet; when it can, each reply will wait in Drafts for your OK.
      </p>
    </article>
  );
}
