import { AlertsFallback } from "@/components/alerts/AlertsFallback";
import { HandoffCards } from "@/components/handoffs/HandoffCards";
import { AppShell } from "@/components/ui/AppShell";
import type { NavItem } from "@/components/ui/NavLinks";
import { getDeps, type Deps } from "@/lib/deps";
import { navCounts } from "@/lib/dashboard/data";
import { dashboardNav } from "@/lib/dashboard/nav";
import { requireDashboardPrincipal } from "@/lib/dashboard/owner";
import type { SessionInfo } from "@/lib/dashboard/session";
import { findSessionWebDeviceId } from "@/lib/dashboard/web-device";
import { logoutAction } from "./actions";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  // Owner or customer (accounts A3). Each page still checks its own role: owner-only pages send a
  // customer to the Account screen, the one screen built for both so far.
  const principal = await requireDashboardPrincipal();
  const owner = principal.session.role === "owner";
  // The owner reads the legacy scope as before; a customer reads only its own tenant.
  const deps = owner ? getDeps() : principal.deps;
  const nav: NavItem[] = dashboardNav(principal.session.role, owner ? await navCounts(deps) : null);
  const push = await webPushState(deps, principal.session);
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
 * this browser's own `web` device (in the session's own tenant). Only a yes/no and the public key
 * reach the page. Any failure means "no", which keeps the fallback cards showing.
 */
async function webPushState(deps: Deps, session: SessionInfo): Promise<{ vapidPublicKey: string | null; serverHasSubscription: boolean }> {
  const off = { vapidPublicKey: null, serverHasSubscription: false };
  try {
    const sender = deps.webPush();
    if (!sender.enabled) return off;
    const id = await findSessionWebDeviceId(deps, session).catch(() => null);
    const has = id ? !!(await deps.webPushSubs.get(id).catch(() => null)) : false;
    return { vapidPublicKey: sender.publicKey, serverHasSubscription: has };
  } catch {
    return off;
  }
}
