/** A refused or expired token: the connection needs reconnecting. Its own module with no imports, so import cycles
 * through the connections service can never leave it undefined (instanceof then throws in the Next bundle). */
export class ReconnectNeeded extends Error {}

/**
 * This server can't read a connection's stored access and can't prove the account is at fault (a wrong or missing
 * credentials key, or no key check value yet: stored-credentials.ts). A temporary failure like any other, never a
 * ReconnectNeeded: syncs record "failed" and are retried, publishing says try again, nothing says reconnect.
 */
export class CredentialsUnavailable extends Error {}
