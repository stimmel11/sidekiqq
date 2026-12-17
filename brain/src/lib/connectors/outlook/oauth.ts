import { issueOAuthState } from "../../platform/connect-legs";
import type { Deps } from "../../deps";
import { pkcePair } from "../../crypto";
import { accountIdFor } from "../../platform/connected-accounts";
import { accountAllowlist, isAllowedAccount } from "../allowed-account";
import { claimConnectedAccount, isOwnersAllowlistedMailbox, releaseConnectedAccount } from "../account-claims";
import type { ConnectResult, OAuthFlow } from "../oauth";
import { MicrosoftAuthError, OUTLOOK_CONNECTOR_ID } from "./auth";

/**
 * Microsoft sign-in for the `outlook` connector behind the generic `/api/connections/outlook/*`
 * routes (docs/CONNECTORS.md §7). Thin wrapper around `MicrosoftAuth`: the single-use `state` and
 * its PKCE verifier live in `ConnectionStore` (10-minute TTL), the refresh token is stored
 * encrypted under connector id "outlook", and nothing here can read, draft or send mail.
 *
 * Only reachable when Microsoft is configured (`MICROSOFT_CLIENT_ID`/`MICROSOFT_CLIENT_SECRET`):
 * otherwise the connector isn't registered, so the connect route 404s, and the callback answers
 * `failed`.
 *
 * `MICROSOFT_ALLOWED_EMAIL` (optional) works like `GOOGLE_ALLOWED_EMAIL`: for the owner
 * tenant, any other mailbox is refused and nothing is saved; customer tenants aren't bound by
 * it (A3-i, `lib/connectors/allowed-account.ts`). The account label comes from Graph `/me` (User.Read).
 *
 * One Microsoft account per tenant (A3-iii, `lib/connectors/account-claims.ts`): the callback reads
 * the account's stable Graph user `id` from `/me` with the fresh access token, claims
 * `g:ident:microsoft:<sha256(id)>` before saving, and stores only the hash on the connection
 * (`accountId`). No usable id → `failed`, nothing saved. Same rules as Google's A3-ii.
 *
 * No `revoke`: Microsoft has no OAuth token revocation endpoint. Disconnect deletes the stored token
 * (a cached access token then stops working: `MicrosoftAuth` re-checks the record on every use); the
 * owner removes the app's consent in their Microsoft account if they want the grant gone too.
 */

export const outlookOAuth: OAuthFlow = {
  async authUrl(deps: Deps): Promise<string> {
    const auth = deps.outlookAuth();
    if (!auth) throw new MicrosoftAuthError("Outlook is not configured on this brain (set MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET).");
    const pkce = pkcePair();
    const state = await issueOAuthState(deps, OUTLOOK_CONNECTOR_ID, pkce.verifier);
    return auth.authorizeUrl({ state, codeChallenge: pkce.challenge });
  },

  async complete(deps: Deps, query: URLSearchParams, base: Deps = deps): Promise<ConnectResult> {
    const error = query.get("error");
    if (error) {
      // Only the owner saying no is "cancelled". consent_required (a work tenant needing admin
      // consent), invalid_scope, server_error etc. are failures. Log the code, never error_description.
      if (error === "access_denied") return { code: "cancelled" };
      console.error("[outlook] sign-in returned an error", error.replace(/[^a-z_]/g, "").slice(0, 40));
      return { code: "failed" };
    }
    const code = query.get("code");
    const state = query.get("state");
    if (!code || !state) return { code: "invalid" };

    // Consume the state first, so a replayed callback can't be used even when Outlook isn't configured.
    const codeVerifier = await deps.connections.consumeState(OUTLOOK_CONNECTOR_ID, state);
    if (!codeVerifier) return { code: "expired" };

    const auth = deps.outlookAuth();
    if (!auth) return { code: "failed" };
    try {
      // Owner tenant only (A3-i): customers connect their own mailbox. Unsure who this is → refuse
      // before talking to Microsoft, without naming the owner's address.
      const guard = await accountAllowlist(deps, "MICROSOFT_ALLOWED_EMAIL");
      if (guard.kind === "unsure") return { code: "failed" };
      const t = await auth.exchangeCode(code, codeVerifier);
      // A3-iii: we must know which account signed in (its stable id) before anything is saved.
      const who = await auth.readIdentity(t.accessToken);
      if (!who.id) {
        console.error("[outlook] callback: Graph /me returned no usable user id; refusing the connect");
        return { code: "failed" };
      }
      const accountId = accountIdFor(who.id);
      const account = who.email;
      if (guard.kind === "owner" && !isAllowedAccount(account, guard.allowed)) {
        return { code: "wrong_account", detail: `This SideKiqq brain only accepts ${guard.allowed}.` };
      }
      // The owner's own mailbox is never attachable to a customer, even before the owner has claimed it.
      if (isOwnersAllowlistedMailbox(deps, guard, "MICROSOFT_ALLOWED_EMAIL", account)) return { code: "account_taken" };

      // Unreadable previous record: its old claim isn't released here; takeover recovers it later
      // (this tenant's connection then names another account).
      const previous = await deps.connections.load(OUTLOOK_CONNECTOR_ID).catch(() => null);
      const claim = await claimConnectedAccount(deps, base, OUTLOOK_CONNECTOR_ID, accountId, account);
      if (claim.kind === "account_taken" || claim.kind === "failed") return { code: claim.kind };
      try {
        await auth.saveConnection(t, deps.clock().toISOString(), account, accountId);
      } catch (err) {
        if (claim.kind === "claimed" && claim.fresh) await releaseConnectedAccount(deps, OUTLOOK_CONNECTOR_ID, accountId);
        throw err;
      }
      // Switched to another Microsoft account: let go of the old one (best effort).
      if (claim.kind === "claimed" && previous?.accountId && previous.accountId !== accountId) {
        await releaseConnectedAccount(deps, OUTLOOK_CONNECTOR_ID, previous.accountId);
      }
      return account ? { code: "connected", account } : { code: "connected" };
    } catch (err) {
      // MicrosoftAuthError messages carry the HTTP status and error code only, never the body or tokens.
      console.error("[outlook] callback failed", err instanceof MicrosoftAuthError ? err.message : (err as Error)?.name);
      return { code: "failed" };
    }
  },
};
