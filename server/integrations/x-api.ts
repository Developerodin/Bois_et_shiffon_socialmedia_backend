/**
 * Where X's calls go, what a login asks for, what a post costs us, and whether the feature is on. From docs.x.com
 * (2026-12-18), not checked on a real account.
 *
 * X_ENABLED=true turns X on. Off: no connecting, and every X post is by hand whatever is connected; a booking whose time
 * comes then is refused before anything is sent. It is also the way back once a brand has connected an account: an older
 * version of this server can't read an X row at all.
 */
export const xEnabled = () => process.env.X_ENABLED === "true";

export const X_API = "https://api.x.com/2";
/** `media` is for pictures, `offline.access` for the refresh token: without it an access ends after two hours. */
export const X_SCOPES = ["tweet.read", "tweet.write", "users.read", "media", "offline.access"];

/** Tenths of a US cent. X charges our app for each post, and more for one with a link in it (owner, 2026-12-18). */
export const X_POST_COST = 15;
export const X_LINK_POST_COST = 200;
/** What one client's posts may cost in a UTC month, $10; past it X posts go by hand. No setting for it (owner). */
export const X_MONTH_LIMIT = 10_000;

/** Whether the account may post more than 280: any subscription but "None". Not known (null) counts as none. */
export const xPremium = (tier: string | null | undefined) => !!tier && tier.toLowerCase() !== "none";
