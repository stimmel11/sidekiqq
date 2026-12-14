import { google } from "googleapis";
import type { Deps } from "../../deps";
import { pkcePair } from "../../crypto";
import { issueOAuthState } from "../../platform/connect-legs";
import { accountAllowlist, isAllowedAccount } from "../allowed-account";
import { createOAuthClient, GOOGLE_SCOPES, type OAuth2Client, type StoredGoogle } from "../../google/auth";
import { optional, required } from "../../env";
import { globalKey, isCustomerTenantPrefix } from "../../platform/keys";
import { accountIdFor, ConnectedAccountIndex, takeOverIfOrphaned } from "../../platform/connected-accounts";
import { depsForTenant, ownerTenantDeps } from "../../tenancy";
import type { ConnectResult, OAuthFlow } from "../oauth";

/**
 * Google sign-in for the `google` connector, behind the generic `/api/connections/google/*` routes
 * (and `/api/google/callback`, the registered redirect URI) (docs/CONNECTORS.md §7, §8 step 3). The redirect URI
 * is unchanged (`GOOGLE_REDIRECT_URI`, default `/api/google/callback`), so no Google Cloud change
 * is needed. PKCE on every flow; the verifier stays server-side with the single-use state.
 */

type CodeChallengeMethod = NonNullable<NonNullable<Parameters<OAuth2Client["generateAuthUrl"]>[0]>["code_challenge_method"]>;

export const googleOAuth: OAuthFlow = {
  async authUrl(deps: Deps): Promise<string> {
    const pkce = pkcePair();
    const state = await issueOAuthState(deps, "google", pkce.verifier);
    return createOAuthClient().generateAuthUrl({
      access_type: "offline",
      prompt: "consent", // force a refresh_token every time
      include_granted_scopes: true,
      scope: [...GOOGLE_SCOPES],
      state,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256" as CodeChallengeMethod,
    });
  },

  async complete(deps: Deps, query: URLSearchParams, base: Deps = deps): Promise<ConnectResult> {
    const error = query.get("error");
    if (error) return { code: "cancelled", detail: `Google returned: ${error.slice(0, 100)}` };
    const code = query.get("code");
    const state = query.get("state");
    if (!code || !state) return { code: "invalid" };

    const codeVerifier = await deps.connections.consumeState("google", state);
    if (!codeVerifier) return { code: "expired" };

    try {
      // Owner tenant only (A3-i): customers connect their own mailbox. Unsure who this is → refuse
      // before talking to Google, without naming the owner's address.
      const guard = await accountAllowlist(deps, "GOOGLE_ALLOWED_EMAIL");
      if (guard.kind === "unsure") return { code: "failed" };
      const client = createOAuthClient();
      const { tokens } = await client.getToken({ code, codeVerifier });
      // A3-ii: the Google account's stable id, from the ID token Google's token endpoint just
      // returned to us over TLS (OIDC Core §3.1.3.7). No id → nothing to bind → refuse.
      const subject = googleIdTokenSubject(tokens.id_token, required("GOOGLE_CLIENT_ID"), deps.clock().getTime());
      if (!subject) {
        console.error("[google] callback: no usable ID token (sub); refusing the connect");
        return { code: "failed" };
      }
      const accountId = accountIdFor(subject);
      client.setCredentials(tokens);
      const profile = await google.gmail({ version: "v1", auth: client }).users.getProfile({ userId: "me" });
      const email = profile.data.emailAddress ?? undefined;

      if (guard.kind === "owner" && !isAllowedAccount(email, guard.allowed)) {
        return { code: "wrong_account", detail: `This SideKiqq brain only accepts ${guard.allowed}.` };
      }
      // The owner's own mailbox is never attachable to a customer, even before the owner has
      // reconnected and so claimed it in the index below.
      const ownerMailbox = optional("GOOGLE_ALLOWED_EMAIL")?.trim();
      if (guard.kind === "none" && ownerMailbox && isCustomerTenantPrefix(deps.tenant.prefix) && isAllowedAccount(email, ownerMailbox)) {
        return { code: "account_taken" };
      }

      const previous = await deps.googleTokens.load();
      let refreshToken = tokens.refresh_token ?? undefined;
      if (!refreshToken && previous && isSameAccount(previous, accountId, email)) refreshToken = previous.refreshToken;
      if (!refreshToken) return { code: "no_refresh_token" };

      // One Google account per tenant. The legacy owner scope (no tenant id: the owner record is
      // unreadable) can't claim; it is the owner, already held to the allowlist above.
      const tenantId = deps.tenant.id;
      const nowMs = () => deps.clock().getTime();
      const index = new ConnectedAccountIndex(deps.kv, "gmail", nowMs);
      let fresh = false;
      if (tenantId) {
        if (isCustomerTenantPrefix(deps.tenant.prefix) && (await ownerHoldsUnclaimed(base, deps, accountId, email))) return { code: "account_taken" };
        let claim = await index.claim(accountId, tenantId);
        if (claim.kind === "taken") claim = await takeOverIfOrphaned(index, accountId, tenantId, (holder) => holderStillHas(base, holder, accountId), nowMs());
        if (claim.kind === "taken") return { code: "account_taken" };
        fresh = claim.fresh;
      } else if (isCustomerTenantPrefix(deps.tenant.prefix)) {
        return { code: "failed" };
      }

      try {
        await deps.googleTokens.save({
          refreshToken,
          ...(email ? { email } : {}),
          accountId,
          ...(tokens.scope ? { scope: tokens.scope } : {}),
          connectedAt: deps.clock().toISOString(),
        });
      } catch (err) {
        if (fresh && tenantId) await index.release(accountId, tenantId).catch(() => undefined);
        throw err;
      }
      // Switched to another Google account: let go of the old one (best effort).
      if (tenantId && previous?.accountId && previous.accountId !== accountId) {
        await index.release(previous.accountId, tenantId).catch((err) => console.warn("[google] could not release the previous account", (err as Error)?.name));
      }
      return { code: "connected", ...(email ? { account: email } : {}) };
    } catch (err) {
      console.error("[google] callback failed", err);
      return { code: "failed" };
    }
  },

  /** Revokes the grant at Google (a refresh token revokes the whole grant). */
  async revoke(secret: string): Promise<void> {
    try {
      await createOAuthClient().revokeToken(secret);
    } catch (err) {
      // Google answers invalid_token / invalid_grant for a token that is already revoked or expired.
      const code = String((err as { response?: { data?: { error?: unknown } } })?.response?.data?.error ?? (err as Error)?.message);
      if (/invalid_(token|grant)/.test(code)) return;
      throw err;
    }
  },
};

/**
 * Whether the holder tenant still has this Google account (see takeOverIfOrphaned). Fails closed:
 * only a provably gone holder is `lost` — its `g:tenant` record absent or readable as `deleting`,
 * or its Google connection absent or readable and naming another account. The owner tenant is
 * never `lost`; an unreadable owner id, tenant record or connection, or any error, is `holds`.
 */
async function holderStillHas(base: Deps, holderTenantId: string, accountId: string): Promise<"holds" | "lost"> {
  try {
    if (isCustomerTenantPrefix(base.tenant.prefix)) return "holds"; // no platform base: can't look, so never take over
    const ownerId = await base.tenants.ownerTenantId();
    if (ownerId === null || ownerId === holderTenantId) return "holds";
    const raw = await base.kv.get(globalKey("tenant", holderTenantId));
    if (raw === null) return "lost";
    const status = (JSON.parse(raw) as { status?: unknown })?.status;
    if (status === "deleting") return "lost";
    if (status !== "active") return "holds";
    const holder = await depsForTenant(base, holderTenantId);
    if (!holder || holder.tenant.id !== holderTenantId) return "holds";
    const found = await holder.connections.inspect("google");
    if (found.kind === "missing") return "lost";
    if (found.kind === "unreadable") return "holds";
    return found.stored.accountId === accountId ? "holds" : "lost";
  } catch (err) {
    console.warn("[google] could not check an account holder; keeping its claim", (err as Error)?.name);
    return "holds";
  }
}

/**
 * The owner's connection saved before A3-ii (no `accountId`), or by the legacy scope (which can't
 * claim), has no index entry. A customer is still refused that account: same `accountId`, or no
 * `accountId` and the same address.
 */
async function ownerHoldsUnclaimed(base: Deps, deps: Deps, accountId: string, email: string | undefined): Promise<boolean> {
  if (isCustomerTenantPrefix(base.tenant.prefix)) return true; // no platform base: can't look, so refuse
  const owner = await ownerTenantDeps(base);
  if (owner.tenant.prefix === deps.tenant.prefix) return false;
  const stored = await owner.connections.load("google");
  if (!stored) return false;
  if (stored.accountId) return stored.accountId === accountId;
  return isAllowedAccount(email, stored.account ?? "");
}

/** Reusing the stored refresh token is only safe for the same Google account. */
function isSameAccount(previous: StoredGoogle, accountId: string, email: string | undefined): boolean {
  if (previous.accountId) return previous.accountId === accountId;
  return isAllowedAccount(email, previous.email ?? "");
}

const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const SUB_RE = /^[A-Za-z0-9_-]{1,255}$/;
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The `sub` of an ID token that came straight from Google's token endpoint, after checking its
 * issuer, audience and expiry. The signature is not checked: the token arrived over TLS from the
 * token endpoint in exchange for our code (OIDC Core §3.1.3.7 allows that), and it is only used to
 * name the account, never to sign anyone in. Null when missing or malformed.
 */
export function googleIdTokenSubject(idToken: string | null | undefined, clientId: string, nowMs: number): string | null {
  if (typeof idToken !== "string") return null;
  const [, payload, ...rest] = idToken.split(".");
  if (payload === undefined || rest.length !== 1) return null;
  let claims: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    claims = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof claims.iss !== "string" || !GOOGLE_ISSUERS.has(claims.iss)) return null;
  const aud = claims.aud;
  if (!(aud === clientId || (Array.isArray(aud) && aud.includes(clientId)))) return null;
  if (typeof claims.exp !== "number" || claims.exp * 1000 + CLOCK_SKEW_MS < nowMs) return null;
  if (typeof claims.sub !== "string" || !SUB_RE.test(claims.sub)) return null;
  return claims.sub;
}
