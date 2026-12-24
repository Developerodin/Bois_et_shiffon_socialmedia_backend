import type { IntegrationProvider } from "@prisma/client";
import { xEnabled } from "@/server/integrations/x-api";

/**
 * Where LinkedIn's calls go, which version they use, what a login asks for, and whether the feature is on.
 *
 * - LinkedIn is on unless LINKEDIN_ENABLED=false (owner, 2026-12-22). Off: no connecting, and every LinkedIn post is by hand whatever is
 *   connected; a booking whose time comes then is refused before anything is sent. It is also the way back once a brand
 *   has connected a Page: an older version of this server can't read a LinkedIn row at all. On, connecting still waits
 *   for LinkedIn's approval of our app (linkedin-open.ts); "force" is on without that wait, for the Page permissions.
 * - LINKEDIN_VERSION: LinkedIn supports a version for at least a year, so 202611 may end from November 2027. Moving is
 *   this constant plus a check of the calls.
 */
export const LINKEDIN_VERSION = "202611";
export const LINKEDIN_REST = "https://api.linkedin.com/rest";
export const linkedinHeaders = (token: string) => ({ authorization: `Bearer ${token}`, "x-restli-protocol-version": "2.0.0", "linkedin-version": LINKEDIN_VERSION });

export const linkedinEnabled = () => process.env.LINKEDIN_ENABLED !== "false";
/**
 * Facebook Reels, FACEBOOK_REELS_ENABLED: empty is off, a comma-separated list of workspace ids is on for those only,
 * "true" is on for everyone. Without a workspace: whether it is on for anyone. Read where a Reel is made or offered and
 * in channelsOff, so turning it off also stops the booked ones at their time. Planned end: once Reels have run for
 * everyone for a while, the setting and this go, and FACEBOOK_REEL leaves OWN_SWITCH (x-allowed.ts).
 */
export const facebookReelsOn = (workspaceId?: string): boolean => onFor(process.env.FACEBOOK_REELS_ENABLED, workspaceId);
/** Facebook stories, FACEBOOK_STORIES_ENABLED: the same for FACEBOOK_STORY. */
export const facebookStoriesOn = (workspaceId?: string): boolean => onFor(process.env.FACEBOOK_STORIES_ENABLED, workspaceId);
function onFor(value: string | undefined, workspaceId?: string): boolean {
  const setting = (value ?? "").trim();
  return setting === "true" || (workspaceId === undefined ? setting !== "" : setting.split(",").some((id) => id.trim() === workspaceId));
}
/** A publishing provider behind a switch that is off: nothing is posted through it, and its connections count as not there. */
export const publishingOff = (provider: IntegrationProvider | null) => (provider === "LINKEDIN" && !linkedinEnabled()) || (provider === "X" && !xEnabled());

/** Accounts as people choose between them: LinkedIn Pages with the same name each get their Page id after it. */
export const namedApart = <T extends { provider: IntegrationProvider; displayName: string; externalAccountId: string }>(accounts: readonly T[]): T[] =>
  accounts.map((a) => (a.provider === "LINKEDIN" && accounts.some((b) => b !== a && b.provider === a.provider && b.displayName === a.displayName) ? { ...a, displayName: `${a.displayName} (${a.externalAccountId})` } : a));

/** The Page permissions: a login asks for these alone while LinkedIn refuses the other two (linkedin-open.ts). */
export const LINKEDIN_PAGE_SCOPES = ["w_organization_social", "r_organization_social", "rw_organization_admin"];
/**
 * What every login asks for (owner, 2026-12-18). The last two are for posting to a person's own profile, which comes
 * later: only Pages are connected now, and nothing about the person is stored. They are asked from the start because a
 * login asking for another list ends every earlier login of that person, on every brand they connected: don't change
 * it without planning for everyone to reconnect. LinkedIn refuses the whole sign-in when our app lacks one of them.
 *
 * Once a list has passed, sign-ins keep to it (linkedin-open.ts): if the Page permissions came first, the other two are
 * not asked for by themselves when LinkedIn grants them. To move to the full list, plan the reconnects, then delete the
 * "linkedin-open:" rows of TransientEntry: the next check starts from the full list. Changing this list, the client id
 * or the redirect URI starts again in the same way.
 */
export const LINKEDIN_SCOPES = [...LINKEDIN_PAGE_SCOPES, "w_member_social", "r_basicprofile"];
/** LinkedIn's names for "your app may not ask for this". The first is the one seen (2026-12-18); the others are from docs. */
export const LINKEDIN_SCOPE_ERRORS = ["invalid_scope_error", "unauthorized_scope_error", "invalid_scope"];
/** Without these a Page can't be listed or posted to. */
export const LINKEDIN_NEEDS = ["w_organization_social", "rw_organization_admin"];
/** The Page roles that may post. LinkedIn's docs name the content admin both ways. */
export const LINKEDIN_POSTING_ROLES = ["ADMINISTRATOR", "DIRECT_SPONSORED_CONTENT_POSTER", "CONTENT_ADMINISTRATOR", "CONTENT_ADMIN"];
/** The most Pages a brand may connect from one login: an agency's sees every client's. */
export const MAX_LINKEDIN_PAGES = 50;
