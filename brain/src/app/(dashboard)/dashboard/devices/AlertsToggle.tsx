"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), WORKER_WAIT_MS);
  });
  try {
    return await Promise.race([navigator.serviceWorker.ready.then((r) => r.pushManager as unknown as PushManagerLike), timeout]);
  } finally {
    clearTimeout(timer);
  }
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

/** The worker registers only in production builds (RegisterServiceWorker); without one, a tap can't work. */
async function hasWorker(): Promise<boolean> {
  try {
    return (await navigator.serviceWorker.getRegistration("/")) !== undefined;
  } catch {
    return false;
  }
}

type View = "checking" | AlertsSupport | "no_worker";

/**
 * "Turn on alerts" for this browser (docs/WEBAPP.md §5). The permission prompt and the
 * subscription happen only inside the button's click handler, never on load. Alerts only inform:
 * a notification has no actions, and nothing here can send a message.
 */
export function AlertsToggle({ vapidPublicKey, serverHasSubscription }: { vapidPublicKey: string | null; serverHasSubscription: boolean }) {
  const router = useRouter();
  const [view, setView] = useState<View>("checking");
  const [on, setOn] = useState(serverHasSubscription);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Set once the owner has tapped: from then on the tap's result is the truth, not the load-time check. */
  const tapped = useRef(false);

  useEffect(() => {
    let live = true;
    (async () => {
      const support = detect();
      if ((support !== "available" && support !== "denied") || !vapidPublicKey) {
        if (live) setView(support);
        return;
      }
      if (!(await hasWorker())) {
        if (live) setView("no_worker");
        return;
      }
      // Reading the existing subscription asks for nothing.
      const has = await browserSubscribed(vapidPublicKey, browserDeps);
      if (!live) return;
      if (!tapped.current) setOn(has && serverHasSubscription);
      setView(support);
    })();
    return () => {
      live = false;
    };
  }, [vapidPublicKey, serverHasSubscription]);

  async function toggle() {
    if (busy) return;
    const wasOn = on;
    if (!wasOn && !vapidPublicKey) return;
    tapped.current = true;
    setBusy(true);
    setError(null);
    // requestPermission must stay the first await inside the tap (Safari), so nothing is awaited before this.
    const out = wasOn ? await turnOffAlerts(browserDeps) : await turnOnAlerts(vapidPublicKey!, browserDeps);
    setBusy(false);
    if (out.ok) {
      setOn(!wasOn);
      router.refresh();
      return;
    }
    if (out.signIn) {
      router.replace(LOGIN);
      return;
    }
    if (typeof Notification !== "undefined" && Notification.permission === "denied") {
      setView("denied"); // its own paragraph says "blocked"; no second message
      return;
    }
    setError(out.error);
  }

  const button = (
    <div>
      <button type="button" onClick={toggle} disabled={busy} className={buttonClass(on ? "secondary" : "primary", "md")}>
        {busy ? (on ? "Turning off…" : "Turning on…") : on ? "Turn off alerts" : "Turn on alerts"}
      </button>
    </div>
  );
  const errorLine = (
    <div aria-live="polite">
      {error && (
        <p role="alert" className="text-body text-danger-ink">
          {error}
        </p>
      )}
    </div>
  );

  if (!vapidPublicKey) {
    // Turning off needs no key, so a browser that is on can always turn off.
    return (
      <div className="flex flex-col gap-3">
        <p className="text-body text-text-muted">Alerts aren&apos;t set up on this SideKiqq server yet.</p>
        {on && button}
        {errorLine}
      </div>
    );
  }
  if (view === "checking") return <p className="text-body text-text-muted">Checking this browser…</p>;
  if (view === "ios_needs_home_screen")
    return (
      <p className="text-body text-text">
        On iPhone and iPad, alerts work only from the Home Screen app. Tap Share in your browser, then <strong>Add to Home Screen</strong>, open SideKiqq from
        there and turn alerts on.
      </p>
    );
  if (view === "unsupported") return <p className="text-body text-text-muted">This browser can&apos;t receive push alerts. Try Chrome, Edge, Firefox or Safari.</p>;
  if (view === "no_worker") return <p className="text-body text-text-muted">The app&apos;s background worker isn&apos;t running in this browser, so alerts can&apos;t be turned on. Reload the page to try again.</p>;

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
        button
      )}
      {errorLine}
    </div>
  );
}
