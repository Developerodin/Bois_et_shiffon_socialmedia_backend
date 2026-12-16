/**
 * Why a connection or a sync doesn't work, in fixed words: no names, no ids, nothing a provider wrote. Pure, so the
 * server and the apps word a cause the same way. Stored as `cause` beside a result's `reason` (DataSyncResult,
 * CatalogSync), which keeps its own values: an older reader ignores the cause and still finds its reason.
 */
export const ACCOUNT_PROBLEMS = {
  /** A setting missing on our server, or a provider refusing our app: never the customer's account. */
  ours: { text: "This is a problem on our side and we're working on it. There is nothing for you to do." },
} as const;
export type AccountProblemId = keyof typeof ACCOUNT_PROBLEMS;
