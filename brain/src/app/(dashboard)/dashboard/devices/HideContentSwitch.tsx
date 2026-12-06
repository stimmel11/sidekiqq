import { buttonClass } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";
import { setAlertsHideContentAction } from "../actions";

const LABEL_ID = "hide-alert-content-label";

/**
 * "Alerts hide content" switch (docs/WEBAPP.md §5). `hidden === null` means the setting couldn't be
 * read: delivery hides content then (fails closed), so instead of a switch showing a state that isn't
 * stored, a plain button offers to save "hidden" for good.
 */
export function HideContentSwitch({ hidden }: { hidden: boolean | null }) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <p id={LABEL_ID} className="text-body text-text">
          Hide alert content on the lock screen
        </p>
        <p className="mt-1 text-small text-text-muted">
          {hidden === null
            ? "The setting couldn't be read, so notifications show only “You have a new alert” for now."
            : "Applies to new alerts on every browser with alerts on. Notifications say only “You have a new alert”; the full text stays in the app. Phone app notifications aren't covered yet."}
        </p>
      </div>
      <form action={setAlertsHideContentAction}>
        <input type="hidden" name="on" value={hidden === true ? "0" : "1"} />
        {hidden === null ? (
          <button type="submit" className={buttonClass("secondary", "md")}>
            Keep content hidden
          </button>
        ) : (
          <button
            type="submit"
            role="switch"
            aria-checked={hidden}
            aria-labelledby={LABEL_ID}
            className={cx(
              "inline-flex min-h-touch items-center gap-2 rounded-md px-2 text-small font-medium transition-colors duration-fast",
              "focus-visible:outline-accent hover:bg-surface-sunken",
              hidden ? "text-text" : "text-text-muted",
            )}
          >
            <span aria-hidden className={cx("relative inline-block h-5 w-9 rounded-pill transition-colors duration-fast", hidden ? "bg-accent" : "bg-line-strong")}>
              <span className={cx("absolute top-0.5 h-4 w-4 rounded-pill bg-surface transition-[left] duration-fast", hidden ? "left-[1.125rem]" : "left-0.5")} />
            </span>
            <span aria-hidden>{hidden ? "On" : "Off"}</span>
          </button>
        )}
      </form>
    </div>
  );
}
