/**
 * Publish refusals a person acts on outside the post, in plain words (server publishing.ts stores them; the apps show
 * them). Meta's own text names the app and user ids: the server logs it and never stores or sends it. Pure: no server
 * imports, so the web reads stored rows the same way.
 *
 * - "expired": Graph's token errors (190, 102, HTTP 401), and LinkedIn's and X's 401. The account needs reconnecting.
 * - "app-access": "Cannot call API for app X on behalf of user Y": the app is in development mode and the person has no
 *   role on it, or lost it. An admin adds them to the Meta app, then reconnects.
 * - "app-inactive": "App not active": Meta paused the app, for every account. Nothing to reconnect: the account stays.
 * - "pinterest-trial": "403 Apps with Trial access may not create Pins in production". Standard access ends it (until
 *   then PINTEREST_API_BASE can point at Pinterest's sandbox for testing).
 */
export const META_APP_REFUSED = /cannot call api for app/i;
export const META_APP_INACTIVE = /app not active/i;
export const PINTEREST_TRIAL = /\b(trial|standard) access\b/i;
/** Meta's wording for a token that no longer works, for rows stored before codes were kept. */
const META_TOKEN_TEXT = /error validating access token|session has expired|access token has expired/i;

export type RefusalKind = "expired" | "app-access" | "app-inactive" | "pinterest-trial";
const META_NAME: Record<string, string> = { META: "Facebook", INSTAGRAM: "Instagram", THREADS: "Threads" };
export const isMetaProvider = (provider: string) => provider in META_NAME;
const NAME: Record<string, string> = { ...META_NAME, LINKEDIN: "LinkedIn", X: "X" };
const name = (provider: string) => NAME[provider] ?? "The account";
/** "Facebook's", "Threads'". */
const owner = (provider: string) => (name(provider).endsWith("s") ? `${name(provider)}'` : `${name(provider)}'s`);

/** `code`: the attempt's errorCode; `reconnect`: the account is marked for reconnect. */
export const REFUSALS: Record<RefusalKind, { code: string; reconnect: boolean; message: (provider: string) => string }> = {
  expired: { code: "connection.reconnect", reconnect: true, message: (p) => `${owner(p)} access expired or was withdrawn — reconnect it.` },
  "app-access": {
    code: "connection.reconnect",
    reconnect: true,
    message: (p) => `${name(p)} needs reconnecting — Meta refused this account for our app (the app may not be active for it, or the person lost their role). An admin can add them to the Meta app, then reconnect.`,
  },
  "app-inactive": {
    code: "meta.appInactive",
    reconnect: false,
    message: (p) => `Meta has paused our app. Posts to ${name(p)} can't go out until it's active again — nothing to reconnect.`,
  },
  "pinterest-trial": {
    code: "pinterest.trialAccess",
    reconnect: false,
    message: () => "Pinterest hasn't approved live posting for this app yet (Trial access). An admin needs Standard access; until then, Pinterest posts can't go out.",
  },
};
const CODES = new Set(Object.values(REFUSALS).map((r) => r.code));

/** Meta's text with ids (six digits or more) and links masked as "…", its own wording kept; other providers' as is. */
export function scrubRefusal(provider: string, text: string): string {
  return isMetaProvider(provider) ? text.replace(/https?:\/\/\S+/g, "…").replace(/\b\d{6,}\b/g, "…") : text;
}

/** The kind a stored refusal's text shows (an attempt stored before its code was kept), or null. */
export function refusalFromText(provider: string, text: string): RefusalKind | null {
  if (provider === "PINTEREST") return /\b403\b/.test(text) && PINTEREST_TRIAL.test(text) ? "pinterest-trial" : null;
  if (!isMetaProvider(provider)) return null;
  if (META_APP_INACTIVE.test(text)) return "app-inactive";
  if (META_APP_REFUSED.test(text)) return "app-access";
  return META_TOKEN_TEXT.test(text) ? "expired" : null;
}

/**
 * What people see of an attempt's stored refusal, and its code. A row carrying one of REFUSALS' codes is already in
 * plain words. Any other (no code, a story's "story.refused" or "story.partlyPosted") whose text shows one of those
 * kinds is worded as it, a partly posted story keeping its "n of m frames are posted." first. Else Meta's text with
 * ids and links masked (scrubRefusal), and the row's own code.
 */
export function publicRefusal(provider: string, error: string | null, target: unknown): { error: string | null; code: string | null } {
  const stored = (target as { errorCode?: unknown } | null)?.errorCode;
  const code = typeof stored === "string" ? stored : null;
  if (!error || (code && CODES.has(code))) return { error, code };
  const kind = refusalFromText(provider, error);
  if (!kind) return { error: scrubRefusal(provider, error), code };
  const frames = /^\d+ of \d+ frames are posted\. /.exec(error)?.[0] ?? "";
  return { error: frames + REFUSALS[kind].message(provider), code: REFUSALS[kind].code };
}
