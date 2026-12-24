import { buttonClass } from "@/components/ui/Button";
import { linkGoogleSignInAction, unlinkGoogleSignInAction } from "../actions";

/**
 * "Sign in with Google" on the Account screen (server actions, no client JS). `linked` is the
 * linked account's address, null when none, "unreadable" when the store didn't answer.
 */
export function GoogleSignInCard({ enabled, linked }: { enabled: boolean; linked: { email: string } | null | "unreadable" }) {
  if (linked === "unreadable") {
    return <p className="text-small text-text-muted">The data store didn&apos;t respond. Reload in a minute.</p>;
  }
  return (
    <div className="flex flex-col gap-4">
      {linked ? (
        <p className="text-small text-text-muted">
          You can sign in with <span className="font-medium text-text">{linked.email}</span>. This only signs you in; it never connects Gmail.
        </p>
      ) : (
        <p className="text-small text-text-muted">
          Link a Google account to sign in without the owner secret. This only signs you in; it never connects Gmail.
        </p>
      )}
      {!enabled && (
        <p className="text-small text-text-muted">Turned off on the server: set GOOGLE_SIGNIN=on and add the sign-in callback to your Google OAuth client.</p>
      )}
      <div className="flex flex-wrap gap-3">
        {enabled && (
          <form action={linkGoogleSignInAction}>
            <button type="submit" className={buttonClass(linked ? "secondary" : "primary", "md")}>
              {linked ? "Link a different Google account" : "Link Google account"}
            </button>
          </form>
        )}
        {linked && (
          <form action={unlinkGoogleSignInAction}>
            <button type="submit" className={buttonClass("danger", "md")}>
              Remove Google sign-in
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
