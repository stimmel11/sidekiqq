import type { KV } from "../kv";

/**
 * Account-wide alert settings (docs/WEBAPP.md §5, "Alerts hide content").
 *
 *  - `<prefix>:settings:alerts` holds `{ "hideContent": boolean }` for the tenant. Absent = content
 *    shown, as before this setting existed.
 *
 * With `hideContent` on, browser notifications (Web Push) carry only a generic title and body, so
 * client names and email gists never reach a lock screen. The alert log, the in-app cards and Today
 * are behind sign-in and keep the full text. FCM to the native apps is not covered yet.
 */

export interface AlertSettings {
  hideContent: boolean;
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = { hideContent: false };

export class AlertSettingsStore {
  constructor(
    private readonly kv: KV,
    private readonly prefix: string,
  ) {}

  private key() {
    return `${this.prefix}:settings:alerts`;
  }

  /**
   * The stored settings, or the defaults when nothing is stored. Throws when the store can't be read
   * or holds something unparseable, so callers decide how to fail (delivery fails closed).
   */
  async get(): Promise<AlertSettings> {
    const raw = await this.kv.get(this.key());
    if (raw === null) return { ...DEFAULT_ALERT_SETTINGS };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("alert settings are unreadable");
    }
    const hide = (parsed as { hideContent?: unknown } | null)?.hideContent;
    if (typeof hide !== "boolean") throw new Error("alert settings are unreadable");
    return { hideContent: hide };
  }

  async setHideContent(hideContent: boolean): Promise<void> {
    await this.kv.set(this.key(), JSON.stringify({ hideContent }));
  }
}

/**
 * Whether this tenant's browser notifications must hide content. Fails closed: if the setting
 * can't be read, content is hidden (a generic alert is better than a leak on a lock screen).
 */
export async function shouldHideAlertContent(store: AlertSettingsStore): Promise<boolean> {
  try {
    return (await store.get()).hideContent;
  } catch (err) {
    console.warn("[alerts] alert settings unreadable; hiding notification content", (err as Error)?.message);
    return true;
  }
}
