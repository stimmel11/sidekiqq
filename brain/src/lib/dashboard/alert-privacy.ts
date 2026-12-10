/** Fixed texts for the Devices screen's "Alerts hide content" outcome codes (never echoes the query). */
const DONE: Record<string, string> = {
  alerts_hidden: "New browser notifications now show only “You have a new alert”. Phone app notifications still show the text.",
  alerts_shown: "Browser notifications now show the alert's title and text.",
};
const ERRORS: Record<string, string> = {
  alerts_save: "Couldn't save the alert setting. Reload and try again.",
};

export function alertPrivacyNotice(q: { done?: string; error?: string }): { tone: "success" | "danger"; text: string } | null {
  if (q.error && Object.prototype.hasOwnProperty.call(ERRORS, q.error)) return { tone: "danger", text: ERRORS[q.error]! };
  if (q.done && Object.prototype.hasOwnProperty.call(DONE, q.done)) return { tone: "success", text: DONE[q.done]! };
  return null;
}
