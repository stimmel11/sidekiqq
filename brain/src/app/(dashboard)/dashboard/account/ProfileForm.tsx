import { buttonClass } from "@/components/ui/Button";
import { PROFILE_NAME_MAX } from "@/lib/profile";
import { saveProfileAction } from "../actions";

const FIELD = "min-h-touch w-full rounded-md border border-line-strong bg-surface px-3 text-body text-text placeholder:text-text-faint";

/**
 * Name + time zone form (server action, no client JS). `name` may be null for an account that
 * hasn't given one yet; the field is then empty and required.
 */
export function ProfileForm({ name, timezone, zones }: { name: string | null; timezone: string; zones: string[] }) {
  return (
    <form action={saveProfileAction} className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <label htmlFor="profile-name" className="text-small font-medium text-text">
          Your name
        </label>
        <input
          id="profile-name"
          name="name"
          required
          maxLength={PROFILE_NAME_MAX}
          autoComplete="name"
          defaultValue={name ?? ""}
          aria-describedby="profile-name-hint"
          className={FIELD}
        />
        <p id="profile-name-hint" className="text-small text-text-muted">
          How SideKiqq refers to you and which promises it counts as yours. Letters, spaces and . , &apos; ’ - only.
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <label htmlFor="profile-timezone" className="text-small font-medium text-text">
          Time zone
        </label>
        <select id="profile-timezone" name="timezone" defaultValue={timezone} aria-describedby="profile-timezone-hint" className={FIELD}>
          {zones.map((z) => (
            <option key={z} value={z}>
              {z.replace(/_/g, " ")}
            </option>
          ))}
        </select>
        <p id="profile-timezone-hint" className="text-small text-text-muted">
          Used for due dates, &ldquo;today&rdquo;, briefs and meeting read-backs.
        </p>
      </div>
      <div>
        <button type="submit" className={buttonClass("primary", "md")}>
          Save
        </button>
      </div>
    </form>
  );
}
