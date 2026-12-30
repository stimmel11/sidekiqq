import { AlertsFallback } from "@/components/alerts/AlertsFallback";
import { HandoffCards } from "@/components/handoffs/HandoffCards";
import { AppShell } from "@/components/ui/AppShell";
import type { NavItem } from "@/components/ui/NavLinks";
import { getDeps } from "@/lib/deps";
import { navCounts } from "@/lib/dashboard/data";
import { currentSession, requireOwnerSession } from "@/lib/dashboard/owner";
import { findSessionWebDeviceId } from "@/lib/dashboard/web-device";
import { logoutAction } from "./actions";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  await requireOwnerSession();
  const deps = getDeps();
  const counts = await navCounts(deps);
  const push = await webPushState(deps);
  const nav: NavItem[] = [
    { href: "/dashboard", label: "Today", icon: "today" },
    { href: "/dashboard/talk", label: "Talk", icon: "talk" },
    { href: "/dashboard/followups", label: "Follow-ups", icon: "followups", count: counts.followups, countLabel: "open" },
    { href: "/dashboard/drafts", label: "Drafts", icon: "drafts", count: counts.drafts, countLabel: "awaiting approval" },
    { href: "/dashboard/commitments", label: "Commitments", icon: "commitments", count: counts.overdue, countLabel: "overdue", urgent: true },
    { href: "/dashboard/messages", label: "Messages", icon: "messages", tabBar: false },
    { href: "/dashboard/devices", label: "Devices", icon: "devices", tabBar: false },
    { href: "/dashboard/connections", label: "Connections", icon: "connections", tabBar: false },
    { href: "/dashboard/account", label: "Account", icon: "account", tabBar: false },
  ];
  const signOut = (
    <form action={logoutAction}>
      <button
        type="submit"
        className="min-h-touch rounded-md px-2 text-small text-nav-muted transition-colors duration-fast hover:text-nav-text focus-visible:outline-accent"
      >
        Sign out
      </button>
    </form>
  );
  return (
    <AppShell nav={nav} signOut={signOut}>
      <HandoffCards />
      <AlertsFallback vapidPublicKey={push.vapidPublicKey} serverHasSubscription={push.serverHasSubscription} />
      {children}
    </AppShell>
  );
}

/**
 * Whether Web Push can reach this browser, for the alert fallback's hide check: the VAPID public
 * key (null when Web Push is off or misconfigured) and whether the brain holds a subscription for
 * this browser's own `web` device. Only a yes/no and the public key reach the page. Any failure
 * means "no", which keeps the fallback cards showing.
 */
async function webPushState(deps: ReturnType<typeof getDeps>): Promise<{ vapidPublicKey: string | null; serverHasSubscription: boolean }> {
  const off = { vapidPublicKey: null, serverHasSubscription: false };
  try {
    const sender = deps.webPush();
    if (!sender.enabled) return off;
    const session = await currentSession();
    const id = session ? await findSessionWebDeviceId(deps, session).catch(() => null) : null;
    const has = id ? !!(await deps.webPushSubs.get(id).catch(() => null)) : false;
    return { vapidPublicKey: sender.publicKey, serverHasSubscription: has };
  } catch {
    return off;
  }
}
