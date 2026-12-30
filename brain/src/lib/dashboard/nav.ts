import type { NavItem } from "@/components/ui/NavLinks";
import type { SessionRole } from "../platform/sessions";

/**
 * The dashboard nav for a session's role (accounts A3, customer readers slice 2). The owner gets
 * every screen with its counts; a customer gets only the screens built for customers (Account so
 * far) and no counts, so nothing from the owner tenant is ever read for it.
 */
export function dashboardNav(role: SessionRole, counts: { overdue: number; drafts: number; followups: number } | null): NavItem[] {
  if (role !== "owner") return [{ href: "/dashboard/account", label: "Account", icon: "account" }];
  const c = counts ?? { overdue: 0, drafts: 0, followups: 0 };
  return [
    { href: "/dashboard", label: "Today", icon: "today" },
    { href: "/dashboard/talk", label: "Talk", icon: "talk" },
    { href: "/dashboard/followups", label: "Follow-ups", icon: "followups", count: c.followups, countLabel: "open" },
    { href: "/dashboard/drafts", label: "Drafts", icon: "drafts", count: c.drafts, countLabel: "awaiting approval" },
    { href: "/dashboard/commitments", label: "Commitments", icon: "commitments", count: c.overdue, countLabel: "overdue", urgent: true },
    { href: "/dashboard/messages", label: "Messages", icon: "messages", tabBar: false },
    { href: "/dashboard/devices", label: "Devices", icon: "devices", tabBar: false },
    { href: "/dashboard/connections", label: "Connections", icon: "connections", tabBar: false },
    { href: "/dashboard/account", label: "Account", icon: "account", tabBar: false },
  ];
}
