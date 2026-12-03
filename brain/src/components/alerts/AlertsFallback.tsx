"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, buttonClass } from "@/components/ui/Button";
import {
  ALERT_POLL_MS,
  alertPath,
  baselineCursor,
  mergeAlertCards,
  pollAlerts,
  showAlertCards,
  type AlertCard,
} from "@/lib/alerts/browser-api";
import { browserSubscribed, type PushManagerLike } from "@/lib/push/browser";

/** Whether this browser holds a push subscription made with `vapidPublicKey`. Never prompts or waits for a worker. */
async function browserHasSubscription(vapidPublicKey: string): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  return browserSubscribed(vapidPublicKey, {
    pushManager: async () => {
      const reg = await navigator.serviceWorker.getRegistration("/");
      return (reg?.pushManager as unknown as PushManagerLike | undefined) ?? null;
    },
  }).catch(() => false);
}

async function cardsVisible(vapidPublicKey: string | null, serverHasSubscription: boolean): Promise<boolean> {
  const permission = typeof Notification === "undefined" ? null : Notification.permission;
  if (permission !== "granted" || !vapidPublicKey || !serverHasSubscription) return showAlertCards({ permission, serverHasSubscription: false, browserSubscribed: false });
  return showAlertCards({ permission, serverHasSubscription, browserSubscribed: await browserHasSubscription(vapidPublicKey) });
}

/**
 * Alerts while the web app is open, for browsers without Web Push (docs/WEBAPP.md §5 fallback).
 * Reads `GET /api/alerts` as the session every 60 s while the page is visible, and when it becomes
 * visible again. The cursor lives in memory only; the first read sets it, so only alerts that
 * arrive after the page opened show. When Web Push really reaches this browser (the brain holds its
 * subscription and the browser holds one with the same VAPID key) the cards stay hidden, since the
 * service worker shows each alert; the cursor keeps moving. Both server facts come from the layout's
 * render, so after alerts are turned on in this tab the cards may still show until the next full
 * load (a duplicate, never a lost alert). If the first read fails, alerts that arrive before a later
 * first read succeeds are not shown as cards (they are still in the Today screen and the log).
 *
 * Cards only inform: the title, the body, a link to a fixed dashboard screen chosen by `kind`, and
 * Dismiss. Nothing here can approve or send anything.
 */
export function AlertsFallback({ vapidPublicKey, serverHasSubscription }: { vapidPublicKey: string | null; serverHasSubscription: boolean }) {
  const [cards, setCards] = useState<AlertCard[]>([]);
  const cursor = useRef<string | null>(null);
  const dismissed = useRef(new Set<string>());
  const busy = useRef(false);
  const stopped = useRef(false);
  const last = useRef(0);

  const refresh = useCallback(async (force: boolean) => {
    if (stopped.current || busy.current || document.visibilityState !== "visible") return;
    // Focus and visibilitychange often fire together: at most one read per 5 s unless the timer asks.
    if (!force && Date.now() - last.current < 5_000) return;
    busy.current = true;
    last.current = Date.now();
    try {
      if (cursor.current === null) {
        const b = await baselineCursor();
        if (b.ok) cursor.current = b.cursor;
        else if (b.status === 401) stopped.current = true;
        return;
      }
      const r = await pollAlerts(cursor.current);
      if (!r.ok) {
        // Signed out: stop polling; the next navigation goes to the sign-in page.
        if (r.status === 401) stopped.current = true;
        return;
      }
      cursor.current = r.cursor;
      if (r.items.length === 0) return;
      if (!(await cardsVisible(vapidPublicKey, serverHasSubscription))) return;
      setCards((prev) => mergeAlertCards(prev, r.items, dismissed.current));
    } finally {
      busy.current = false;
    }
  }, [vapidPublicKey, serverHasSubscription]);

  useEffect(() => {
    void refresh(true);
    const timer = window.setInterval(() => void refresh(true), ALERT_POLL_MS);
    const onShow = () => void refresh(false);
    window.addEventListener("focus", onShow);
    document.addEventListener("visibilitychange", onShow);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onShow);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [refresh]);

  const dismiss = useCallback((id: string) => {
    dismissed.current.add(id);
    setCards((xs) => xs.filter((x) => x.id !== id));
  }, []);

  if (cards.length === 0) return null;
  return (
    <section aria-label="New alerts" aria-live="polite" className="mb-6 space-y-3">
      {cards.map((c) => (
        <article key={c.id} className={`rounded-lg border bg-surface px-5 py-4 ${c.critical ? "border-danger" : "border-line"}`}>
          <p className="text-small text-text-muted">{c.critical ? "Critical alert" : "New alert"}</p>
          <p className="mt-1 font-heading text-h3 text-text">{c.title}</p>
          {c.body ? <p className="mt-1 whitespace-pre-line text-body text-text">{c.body}</p> : null}
          <div className="mt-3 flex flex-wrap gap-2">
            <Link href={alertPath(c.kind)} className={buttonClass("secondary", "md")} onClick={() => dismiss(c.id)}>
              View
            </Link>
            <Button variant="ghost" onClick={() => dismiss(c.id)}>
              Dismiss
            </Button>
          </div>
        </article>
      ))}
    </section>
  );
}
