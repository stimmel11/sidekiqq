import type { Metadata } from "next";
import { Card } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { getDeps } from "@/lib/deps";
import { accountNotice, timeZoneOptions } from "@/lib/dashboard/account";
import { requireDashboardPrincipal } from "@/lib/dashboard/owner";
import type { TenantProfile } from "@/lib/profile";
import { ProfileForm } from "./ProfileForm";
import { SignOutEverywhereForm } from "./SignOutEverywhereForm";
import { GoogleSignInCard } from "./GoogleSignInCard";
import { googleSignInEnabled, linkedGoogleSignIn } from "@/lib/dashboard/google-signin";

export const metadata: Metadata = { title: "Account" };
export const dynamic = "force-dynamic";

export default async function AccountPage({ searchParams }: { searchParams: Promise<{ done?: string; error?: string }> }) {
  // Owner or customer (accounts A3): each edits only its own tenant's profile (the owner's is the
  // owner tenant, the same profile the ask route and the scan read).
  const principal = await requireDashboardPrincipal();
  const owner = principal.session.role === "owner";
  const notice = accountNotice(await searchParams);
  // get(), not resolve(): if the store can't be read, show that instead of a form prefilled with
  // defaults the person might save over their real values.
  let profile: TenantProfile | null = null;
  try {
    profile = await principal.deps.profile.get();
  } catch (err) {
    console.error("[account] profile unreadable", (err as Error)?.message);
  }

  // Google sign-in linking is owner-only for now (customers already sign in with the Google account they signed up with).
  let googleLinked: Awaited<ReturnType<typeof linkedGoogleSignIn>> = "unreadable";
  if (owner) {
    try {
      googleLinked = await linkedGoogleSignIn(getDeps());
    } catch (err) {
      console.error("[account] google sign-in link unreadable", (err as Error)?.message);
    }
  }

  return (
    <>
      <PageHeader title="Account" lede="Your name and time zone, used in every answer, brief and reminder." />
      {notice && (
        <div className="mb-6">
          <Notice tone={notice.tone}>{notice.text}</Notice>
        </div>
      )}
      {profile ? (
        <Card title="Profile" className="mb-8">
          <ProfileForm name={profile.name} timezone={profile.timezone} zones={timeZoneOptions(profile.timezone)} />
        </Card>
      ) : (
        <EmptyState title="Profile unavailable">The data store didn&apos;t respond. Reload in a minute.</EmptyState>
      )}
      {owner && (
        <Card title="Sign in with Google" className="mb-8">
          <GoogleSignInCard enabled={googleSignInEnabled()} linked={googleLinked} />
        </Card>
      )}
      <Card title="Signed-in browsers" className="mb-8">
        <SignOutEverywhereForm owner={owner} />
      </Card>
    </>
  );
}
