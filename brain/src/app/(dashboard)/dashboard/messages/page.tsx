import type { Metadata } from "next";
import Link from "next/link";
import { Tag } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { ListRow } from "@/components/ui/ListRow";
import { PageHeader } from "@/components/ui/PageHeader";
import { getDeps } from "@/lib/deps";
import { dashboardTimeZone, formatDateTime, plural } from "@/lib/dashboard/format";
import { loadMessagesOverview } from "@/lib/dashboard/messages";
import { requireOwnerSession } from "@/lib/dashboard/owner";
import { ownerTenantDeps } from "@/lib/tenancy";

export const metadata: Metadata = { title: "Messages" };
export const dynamic = "force-dynamic";

/**
 * Read-only list of the conversations the owner's phones reported (docs/CHANNELS.md §5.2). Titles
 * and labels are untrusted and rendered as text only. Nothing on this screen changes or sends.
 */
export default async function MessagesPage() {
  await requireOwnerSession();
  const deps = await ownerTenantDeps(getDeps());
  const [overview, tz] = await Promise.all([loadMessagesOverview(deps), dashboardTimeZone(deps)]);
  const { channels, threads, moreThreads } = overview;

  return (
    <>
      <PageHeader
        title="Messages"
        lede={
          threads.length
            ? `${plural(threads.length + moreThreads, "conversation")} your phone shared with SideKiqq, newest first. Message text is deleted after ${deps.repos.channels.limits.retentionDays} days.`
            : undefined
        }
      />
      {channels.length > 0 && (
        <p className="mb-4 flex flex-wrap items-center gap-2 text-small text-text-muted">
          <span>Channels:</span>
          {channels.map((c) => (
            <Tag key={c.id} tone={c.statusLabel ? "accent" : "neutral"}>
              {c.label}
              {c.statusLabel ? ` · ${c.statusLabel}` : ""}
            </Tag>
          ))}
        </p>
      )}
      {threads.length === 0 ? (
        <EmptyState title="No messages yet">
          Conversations your phone shares with SideKiqq (texts, Messenger) show up here. SideKiqq only reads them; it never
          replies on its own.
        </EmptyState>
      ) : (
        <>
          <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
            {threads.map((t) => (
              <ListRow
                key={t.id}
                title={
                  <Link href={`/dashboard/messages/${encodeURIComponent(t.id)}`} className="break-words hover:underline focus-visible:outline-accent">
                    {t.title}
                  </Link>
                }
                badges={
                  <>
                    <Tag>{t.channel.kindLabel}</Tag>
                    {t.isGroup && <Tag>Group</Tag>}
                    {t.muted && <Tag>Muted</Tag>}
                    {t.channel.statusLabel && <Tag tone="accent">{t.channel.statusLabel}</Tag>}
                    {t.client && <Tag>{t.client}</Tag>}
                  </>
                }
                detail={t.channel.label}
                meta={`${plural(t.messageCount, "message")} stored · last ${formatDateTime(t.lastMessageAt, tz)}`}
              />
            ))}
          </ul>
          {moreThreads > 0 && <p className="mt-3 text-small text-text-muted">{plural(moreThreads, "older conversation")} not shown.</p>}
        </>
      )}
    </>
  );
}
