import { buttonClass } from "@/components/ui/Button";
import { signOutEverywhereAction } from "../actions";

/** "Sign out everywhere" (server action, no client JS). Signs this browser out too. */
export function SignOutEverywhereForm({ owner = true }: { owner?: boolean }) {
  return (
    <form action={signOutEverywhereAction} className="flex flex-col gap-4">
      <p className="text-small text-text-muted">
        Signs out every browser and installed web app signed in to SideKiqq, including this one, and turns off their alerts. Paired
        devices (phone, watch, glasses, Reachy) keep working{owner ? "; revoke those on the Devices screen." : "."}
      </p>
      <div>
        <button type="submit" className={buttonClass("danger", "md")}>
          Sign out everywhere
        </button>
      </div>
    </form>
  );
}
