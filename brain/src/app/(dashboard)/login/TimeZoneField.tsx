"use client";

import { useEffect, useState } from "react";

/**
 * Hidden `timezone` field for "Create an account with Google": the browser's IANA time zone, read
 * after hydration (empty before, or when the browser can't tell). The server re-checks it
 * (`normalizeTimeZone`) and the new account's profile uses it instead of UTC.
 */
export function browserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.length <= 64 ? tz : "";
  } catch {
    return "";
  }
}

export function TimeZoneField() {
  const [tz, setTz] = useState("");
  useEffect(() => setTz(browserTimeZone()), []);
  return <input type="hidden" name="timezone" value={tz} />;
}
