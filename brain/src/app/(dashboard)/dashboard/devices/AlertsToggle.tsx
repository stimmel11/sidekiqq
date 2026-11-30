"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { buttonClass } from "@/components/ui/Button";
import {
  alertsSupport,
  browserSubscribed,
  turnOffAlerts,
  turnOnAlerts,
  type AlertsDeps,
  type AlertsSupport,
  type PushManagerLike,
} from "@/lib/push/browser";

const LOGIN = `/login?next=${encodeURIComponent("/dashboard/devices")}`;
const WORKER_WAIT_MS = 4000;

/** This page's active service worker's push manager (null if none becomes ready in time). */
async function pushManager(): Promise<PushManagerLike | null> {
  if (!("serviceWorker" in navigator)) return null;
  const ready = navigator.serviceWorker.ready.then((r) => r.pushManager as unknown as PushManagerLike);
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), WORKER_WAIT_MS));
  return Promise.race([ready, timeout]);
}

const browserDeps: AlertsDeps = {
  fetch: (input, init) => globalThis.fetch(input, init),
  requestPermission: () => Notification.requestPermission(),
  pushManager,
};

function detect(): AlertsSupport {
  const nav = navigator as Navigator & { standalone?: boolean };
  return alertsSupport({
    secure: window.isSecureContext,
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    standalone: window.matchMedia?.("(display-mode: standalone)").matches === true || nav.standalone === true,
    permission: typeof Notification === "undefined" ? null : Notification.permission,
    hasServiceWorker: "serviceWorker" in navigator,
    hasPushManager: "PushManager" in window,
  });
}

type View = "checking" | AlertsSupport;

/**
 * "Turn on alerts" for this browser (docs/WEBAPP.md §5). The permission prompt and the
 * subscription happen only inside the button's click handler, never on load. Alerts only inform:
 * a notification has no actions, and nothing here can send a message.
 */
export function AlertsToggle({ vapidPublicKey, serverHasSubscription }: { vapidPublicKey: string | null; serverHasSubscription: boolean }) {
  const router = useRouter();
  const [view, setView] = useState<View>("checking");
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const support = detect();
    setView(support);
    if ((support !== "available" && support !== "denied") || !vapidPublicKey) return;
    // Reading the existing subscription asks for nothing.
    let live = true;
    browserSubscribed(vapidPublicKey, browserDeps).then((has) => {
      if (live) setOn(has && serverHasSubscription);
    });
    return () => {
      live = false;
    };
  }, [vapidPublicKey, serverHasSubscription]);

  async function toggle() {
    if (!vapidPublicKey || busy) return;
    setBusy(true);
    setError(null);
    const out = on ? await turnOffAlerts(browserDeps) : await turnOnAlerts(vapidPublicKey, browserDeps);
    setBusy(false);
    if (out.ok) {
      setOn(!on);
      router.refresh();
      return;
    }
    if (out.signIn) {
      router.replace(LOGIN);
      return;
    }
    setError(out.error);
    if (typeof Notification !== "undefined" && Notification.permission === "denied") setView("denied");
  }

  if (!vapidPublicKey) return <p className="text-body text-text-muted">Alerts aren&apos;t set up on this SideKiqq server yet.</p>;
  if (view === "checking") return <p className="text-body text-text-muted">Checking this browser…</p>;
  if (view === "ios_needs_home_screen")
    return (
      <p className="text-body text-text">
        On iPhone and iPad, alerts work only from the Home Screen app. In Safari, tap Share, then <strong>Add to Home Screen</strong>, open SideKiqq from there and
        turn alerts on.
      </p>
    );
  if (view === "unsupported") return <p className="text-body text-text-muted">This browser can&apos;t receive push alerts. Try Chrome, Edge, Firefox or Safari.</p>;

  return (
    <div className="flex flex-col gap-3">
      <p className="text-body text-text">
        {on ? "Alerts are on for this browser." : "Get a notification when something needs you, even with SideKiqq closed."}{" "}
        <span className="text-text-muted">Alerts show who and what; you act on them in the app.</span>
      </p>
      {view === "denied" && !on ? (
        <p role="alert" className="text-body text-danger-ink">
          Notifications are blocked for this site. Allow them in the browser&apos;s site settings, then reload.
        </p>
      ) : (
        <div>
          <button type="button" onClick={toggle} disabled={busy} className={buttonClass(on ? "secondary" : "primary", "md")}>
            {busy ? (on ? "Turning off…" : "Turning on…") : on ? "Turn off alerts" : "Turn on alerts"}
          </button>
        </div>
      )}
      <div aria-live="polite">
        {error && (
          <p role="alert" className="text-body text-danger-ink">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
