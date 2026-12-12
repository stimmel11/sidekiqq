import type { ChannelKind, ReplyVia } from "./records";

/**
 * Server-side allowlist of Android apps whose notifications a phone may report (docs/CHANNELS.md §5.1).
 * The device names only the package; the brain decides the channel kind and how a reply could go.
 * Unknown packages are refused (400 `unknown_app`).
 *
 * Not listed yet, on purpose:
 * - `com.whatsapp` (personal WhatsApp): owner decision 6 in docs/CHANNELS.md §8 is still open.
 * - phone/voicemail apps: which ones is OPEN in the design (§1.3).
 */
export const ANDROID_APPS: Readonly<Record<string, { kind: ChannelKind; replyVia: ReplyVia }>> = Object.freeze({
  "com.google.android.apps.messaging": { kind: "sms", replyVia: "notification_action" },
  "com.samsung.android.messaging": { kind: "sms", replyVia: "notification_action" },
  "com.facebook.orca": { kind: "messenger", replyVia: "notification_action" },
  // Facebook app activity (group posts, comments, mentions): read-only, no reply route.
  "com.facebook.katana": { kind: "facebook", replyVia: "none" },
});

export function androidApp(appPackage: string): { kind: ChannelKind; replyVia: ReplyVia } | null {
  return Object.prototype.hasOwnProperty.call(ANDROID_APPS, appPackage) ? ANDROID_APPS[appPackage]! : null;
}
