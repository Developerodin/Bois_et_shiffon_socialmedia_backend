import type { FaultId } from "./our-faults";

/** A refused or expired token: the connection needs reconnecting. Its own module with no imports at run time, so import cycles
 * through the connections service can never leave it undefined (instanceof then throws in the Next bundle). */
export class ReconnectNeeded extends Error {}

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
