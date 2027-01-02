import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { safeNextPath } from "@/lib/dashboard/guard";
import { CUSTOMER_HOME_PATH, currentDashboardPrincipal } from "@/lib/dashboard/owner";
import { customerSignUpEnabled, googleSignInEnabled, loginNotice } from "@/lib/dashboard/google-signin";
import { signupMode } from "@/lib/platform/invites";
import { buttonClass } from "@/components/ui/Button";
import { googleSignInAction, googleSignUpAction } from "./actions";
import { LoginForm } from "./LoginForm";
import { TimeZoneField } from "./TimeZoneField";

export const metadata: Metadata = { title: "Sign in" };
export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const q = await searchParams;
  const next = safeNextPath(q.next);
  const notice = loginNotice(q.error);
  const google = googleSignInEnabled();
  const signup = customerSignUpEnabled();
  const needsInvite = signup && signupMode() === "invite";
  const principal = await currentDashboardPrincipal();
  if (principal) redirect(principal.session.role === "owner" ? next : CUSTOMER_HOME_PATH);
  return (
    <main className="grid min-h-dvh bg-bg text-text md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <section className="hidden flex-col justify-between bg-nav p-10 text-nav-text md:flex">
        <span className="flex items-center gap-2 font-heading text-[1.25rem] font-semibold tracking-[-0.02em]">
          <span aria-hidden className="h-2.5 w-2.5 rounded-sm bg-accent" />
          SideKiqq
        </span>
        <div className="max-w-[22ch]">
          <p className="font-heading text-display">It goes where you go.</p>
        </div>
        <p className="max-w-[44ch] text-small text-nav-muted">
          Nothing leaves your outbox until you approve it. Every draft waits here, on your watch, or in your glasses for an explicit yes.
        </p>
      </section>
      <section className="flex items-center justify-center px-4 pt-[calc(3rem+env(safe-area-inset-top))] pb-[calc(3rem+env(safe-area-inset-bottom))]">
        <div className="w-full max-w-[24rem]">
          <span className="mb-8 flex items-center gap-2 font-heading text-[1.25rem] font-semibold tracking-[-0.02em] md:hidden">
            <span aria-hidden className="h-2.5 w-2.5 rounded-sm bg-accent" />
            SideKiqq
          </span>
          <h1 className="font-heading text-h1">Sign in</h1>
          <p className="mb-6 mt-1 text-body text-text-muted">{signup ? "Sign in to your SideKiqq account." : "This dashboard has one owner."}</p>
          {notice && (
            <p role="alert" className="mb-4 text-small font-medium text-danger-ink">
              {notice}
            </p>
          )}
          <LoginForm next={next} />
          {google && (
            <form action={googleSignInAction} className="mt-4">
              <input type="hidden" name="next" value={next} />
              <button type="submit" className={buttonClass("secondary", "md", "w-full")}>
                Sign in with Google
              </button>
              <p className="mt-2 text-small text-text-muted">
                {signup ? "For accounts created with Google, and an owner who linked one on the Account screen." : "Works once you\u2019ve linked a Google account on the Account screen."}
              </p>
            </form>
          )}
          {signup && (
            <form action={googleSignUpAction} className="mt-8 flex flex-col gap-2 border-t border-line pt-6">
              <h2 className="font-heading text-h3">New here?</h2>
              <TimeZoneField />
              {needsInvite && (
                <>
                  <label htmlFor="invite" className="text-small font-medium text-text">
                    Invite code
                  </label>
                  <input
                    id="invite"
                    name="invite"
                    type="text"
                    required
                    maxLength={64}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    placeholder="XXXX-XXXX-XXXX"
                    className="min-h-touch w-full rounded-md border border-line-strong bg-surface px-3 font-mono text-body text-text placeholder:text-text-faint focus-visible:border-text"
                  />
                </>
              )}
              <button type="submit" className={buttonClass("secondary", "md", "w-full")}>
                Create an account with Google
              </button>
              <p className="text-small text-text-muted">SideKiqq only asks Google for your name and email address to sign you in, and starts your profile with your first name and this browser’s time zone. Connecting your mailbox is a separate step.</p>
            </form>
          )}
        </div>
      </section>
    </main>
  );
}
