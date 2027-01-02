"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getDeps } from "@/lib/deps";
import { safeNextPath } from "@/lib/dashboard/guard";
import { loginWithOwnerSecret } from "@/lib/dashboard/owner";
import { SIGNIN_COOKIE, signInCookieOptions, startGoogleSignIn } from "@/lib/dashboard/google-signin";

export type LoginState = { error?: string } | undefined;

export async function loginAction(_prev: LoginState, form: FormData): Promise<LoginState> {
  const secret = form.get("secret");
  const next = form.get("next");
  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
  let result;
  try {
    result = await loginWithOwnerSecret(getDeps(), typeof secret === "string" ? secret : "", ip);
  } catch (err) {
    console.error("[dashboard] login failed", err);
    return { error: "Sign-in is unavailable: the server can't reach its database." };
  }
  if (!result.ok) return { error: result.error };
  redirect(safeNextPath(typeof next === "string" ? next : null));
}

/**
 * "Sign in with Google" (lib/dashboard/google-signin.ts): sets this browser's single-use binding
 * cookie and sends it to Google. Failures come back to the login page as a fixed code.
 */
export async function googleSignInAction(form: FormData): Promise<void> {
  const next = form.get("next");
  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
  let result: Awaited<ReturnType<typeof startGoogleSignIn>>;
  try {
    result = await startGoogleSignIn(getDeps(), { purpose: "signin", next: typeof next === "string" ? next : null, ip });
  } catch (err) {
    console.error("[dashboard] google sign-in start failed", err instanceof Error ? err.message : "unknown error");
    result = { ok: false, error: "failed" };
  }
  if (!result.ok) redirect(`/login?error=google_${result.error}`);
  (await cookies()).set(SIGNIN_COOKIE, result.browser, signInCookieOptions());
  redirect(result.url);
}

/**
 * "Create an account with Google" (customer sign-up, lib/dashboard/google-signin.ts purpose
 * `signup`): checks the invite code (invite mode), sets the binding cookie and sends the browser to
 * Google. The code itself never leaves the server; failures come back as a fixed code.
 */
export async function googleSignUpAction(form: FormData): Promise<void> {
  const invite = form.get("invite");
  const timezone = form.get("timezone");
  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
  let result: Awaited<ReturnType<typeof startGoogleSignIn>>;
  try {
    result = await startGoogleSignIn(getDeps(), {
      purpose: "signup",
      invite: typeof invite === "string" ? invite : null,
      timezone: typeof timezone === "string" ? timezone : null,
      ip,
    });
  } catch (err) {
    console.error("[dashboard] google sign-up start failed", err instanceof Error ? err.message : "unknown error");
    result = { ok: false, error: "failed" };
  }
  if (!result.ok) redirect(`/login?error=google_${result.error}`);
  (await cookies()).set(SIGNIN_COOKIE, result.browser, signInCookieOptions());
  redirect(result.url);
}
