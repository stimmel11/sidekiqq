import { NextResponse } from "next/server";

/** `to` is always a same-site path built from fixed codes (outcomeDestination). */
export function bouncePage(to: string): NextResponse {
  if (!to.startsWith("/") || to.startsWith("//") || to.includes("\\")) to = "/login";
  const esc = to.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="0;url=${esc}"><title>SideKiqq</title><body><p><a href="${esc}">Continue</a></p></body>`;
  return new NextResponse(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // The URL carries Google's code and our state: never send it on.
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}
