import type { IntegrationProvider } from "@prisma/client";
import { ACCOUNT_PROBLEMS, type AccountProblemId } from "@/shared";
import type { FaultId } from "./our-faults";

/** A refused or expired token: the connection needs reconnecting. Its own module with no imports at run time, so import cycles
 * through the connections service can never leave it undefined (instanceof then throws in the Next bundle). */
export class ReconnectNeeded extends Error {
  /** `problem`: why the provider refuses, when that isn't the token (a sync then doesn't mark the connection). */
  constructor(message?: string, readonly problem?: AccountProblemId) {
    super(message);
  }
}

/** A read that failed for a known reason (account-problems.ts). Retried like any other error; the sync stores the reason. */
export class KnownFailure extends Error {
  constructor(message: string, readonly problem: AccountProblemId) {
    super(message);
  }
}

/**
 * A fault of ours, not the account's (our-faults.ts lists them): a setting this server lacks (the credentials key, a
 * provider's app keys, AskCart's), or a provider refusing our own app. A temporary failure like any other, never a
 * ReconnectNeeded: syncs record "failed" with the cause `ours` and are retried, so a server that has the setting may do
 * it; publishing says try again, nothing says reconnect. The message is the fault's id alone: it reaches the log and the
 * job's row, so no account name (a Google one is an e-mail address).
 */
export class CredentialsUnavailable extends Error {
  constructor(readonly fault: FaultId) {
    super(`our fault: ${fault}`);
  }
}

/**
 * The known cause behind an error a sync met: its own `problem`, ours, or no answer at all (fetch's network failure and
 * our timeouts). Undefined: the general sentence of the result's reason. `deadline`: the job's own; once it has passed, a
 * timeout is ours and says nothing about the provider. A redirect we refuse fails like the network, but is an answer.
 */
export function problemOf(e: unknown, deadline?: AbortSignal): AccountProblemId | undefined {
  if (e instanceof CredentialsUnavailable) return "ours";
  if (!(e instanceof Error)) return undefined;
  if (e.name === "TimeoutError") return deadline?.aborted ? undefined : "provider-down";
  if (e instanceof TypeError && e.message === "fetch failed") return (e.cause as Error | undefined)?.message === "unexpected redirect" ? undefined : "provider-down";
  return (e as { problem?: AccountProblemId }).problem;
}

/**
 * Meta's subcodes for a login it no longer takes (codes 190 and 102), from its docs (graph-api/guides/error-handling), not
 * checked on a real account. Expired (463) and invalid (467) say no more than the general cause.
 */
const META_SUBCODES: Record<number, AccountProblemId> = {
  458: "meta-app-removed", 459: "meta-confirm-account", 460: "meta-password-changed", 464: "meta-confirm-account", 492: "meta-page-role-lost",
};
/** Google's OAuth error for a Workspace administrator's rules, from its docs (identity/protocols/oauth2/web-server). */
const GOOGLE_POLICY = "admin_policy_enforced";

/**
 * Why `provider` no longer takes an account's access, for markReconnect: the cause its refusal names, else the provider's
 * general one. `refusal`: a ProviderError, or the `error` object of a Graph answer. AskCart has its own (askCartProblem).
 */
export function loginProblem(provider: IntegrationProvider, refusal?: unknown): AccountProblemId {
  const { code, subcode, error_subcode } = (refusal ?? {}) as { code?: unknown; subcode?: unknown; error_subcode?: unknown };
  switch (provider) {
    case "META": case "INSTAGRAM": case "THREADS": case "META_ADS": {
      const cause = META_SUBCODES[Number(subcode ?? error_subcode)] ?? "meta-access-ended";
      return cause === "meta-confirm-account" && (provider === "INSTAGRAM" || provider === "THREADS") ? "meta-confirm-in-app" : cause;
    }
    case "GOOGLE": case "GOOGLE_BUSINESS": case "GOOGLE_ADS": case "YOUTUBE": return code === GOOGLE_POLICY ? "google-workspace-blocked" : "google-access-ended";
    case "SHOPIFY": return "shopify-token-refused";
    case "REDDIT": return "reddit-access-ended";
    case "PINTEREST": case "LINKEDIN": case "X": return "access-ended";
  }
}

/** What to say of a login that still works but ends soon and can't renew itself (noRefresh). */
export const endingProblem = (provider: IntegrationProvider) => (provider === "META_ADS" ? "meta-access-ending" : "access-ending") satisfies AccountProblemId;

/**
 * Why an account was marked, or undefined. A cause counts only beside its own sentence (markedWith, stored-credentials.ts): a server from before
 * causes were kept writes its own text and leaves the column, so an old cause never explains a new mark. The ceiling: a
 * cause whose sentence is reworded no longer counts for rows marked before; they keep their stored sentence.
 */
export const causeOf = (c: { problem: string | null; lastError: string | null }) =>
  c.problem !== null && Object.hasOwn(ACCOUNT_PROBLEMS, c.problem) && ACCOUNT_PROBLEMS[c.problem as AccountProblemId].text === c.lastError ? (c.problem as AccountProblemId) : undefined;
