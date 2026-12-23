import { hashToken, newToken } from "@/server/auth/tokens";
import { claimTransient, getTransient, putTransient } from "@/server/db/transient";
import { LINKEDIN_PAGE_SCOPES, LINKEDIN_SCOPE_ERRORS, LINKEDIN_SCOPES, linkedinEnabled } from "@/server/integrations/linkedin-api";
import { providerConfig, PROVIDERS } from "@/server/integrations/providers";
import { endFault, reportFault } from "@/server/services/our-faults";

/**
 * Whether LinkedIn lets people sign in to our app yet, and for which permissions (owner, 2026-12-18: connecting opens by
 * itself once LinkedIn approves the app). It decides only whether connecting is offered: never posting, existing Pages
 * or by hand.
 *
 * It opens the sign-in address as a browser with no login would. Seen on 2026-12-18 while closed: a 200 page that sends
 * the browser back to our callback with error=invalid_scope_error. Open was NOT seen (our app had no permission yet): it
 * is taken as a redirect to LinkedIn's sign-in, or its form. If LinkedIn does it another way the answer stays "unknown",
 * connecting stays closed, the log below says what came, and the platform admins are told once it lasts (UNCLEAR_TIMES).
 */
const ASK_MS = 3_000;
/** The longest a page waits for a check; past it the last answer is used and the check goes on by itself. */
const PAGE_WAIT_MS = 1_500;
const CLOSED_MS = 15 * 60_000;
const OPEN_MS = 60 * 60_000;
/** Frees the turn of a check that died. Longer than the two questions one check can ask. */
const TURN_MS = 30_000;
const KEEP_MS = 365 * 86_400_000;
/** Unclear answers in a row, at least 15 minutes apart, before it is a fault: never one timeout. */
const UNCLEAR_TIMES = 4;

type Answer = "open" | "closed" | "unknown";
/**
 * `scopes`: the list a sign-in may ask for, null while closed; `next`: when to ask again; `passed`: the list that last
 * passed, kept while closed; `unclear`: unclear answers in a row.
 */
type Kept = { scopes: string[] | null; next: number; passed: string[] | null; unclear: number };

async function ask(cfg: { clientId: string; redirectUri: string }, scopes: string[]): Promise<Answer> {
  let said = "no answer";
  try {
    const signal = AbortSignal.timeout(ASK_MS);
    let url = new URL(PROVIDERS.LINKEDIN.authorizeUrl({ clientId: cfg.clientId, redirectUri: cfg.redirectUri, state: newToken().raw, scope: scopes.join(",") }));
    for (let hop = 0; hop < 4; hop++) {
      const res = await fetch(url.href, { redirect: "manual", signal });
      const to = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && to) {
        const next = new URL(to, url);
        if (next.href.startsWith(cfg.redirectUri)) return sentBack(next.searchParams.get("error"));
        said = `sent to ${next.host}${next.pathname}`.slice(0, 200);
        if (next.protocol !== "https:" || !/(^|\.)linkedin\.com$/.test(next.hostname)) break;
        if (/^\/(uas\/|checkpoint\/lg\/)?(login|sign-in)(\/|$)/.test(next.pathname)) return "open";
        url = next;
        continue;
      }
      said = `status ${res.status}`;
      if (res.status !== 200) break;
      const page = (await res.text()).replaceAll("&amp;", "&");
      const back = page.indexOf(cfg.redirectUri);
      const error = back < 0 ? undefined : /^[^\s"'<>]*?[?&]error=(\w+)/.exec(page.slice(back))?.[1];
      if (error) return sentBack(error);
      if (/\sname=["']session_password["']/.test(page)) return "open";
      said = `a page: ${/error__message-text">([^<]*)/.exec(page)?.[1]?.trim().slice(0, 150) ?? "not known"}`;
      break;
    }
  } catch (e) {
    said = (e as Error)?.name ?? said;
  }
  return unknown(said);
}
const sentBack = (error: string | null): Answer => (error && LINKEDIN_SCOPE_ERRORS.includes(error) ? "closed" : unknown(`sent back: ${error}`));
function unknown(said: string): Answer {
  console.warn("[linkedin] can't tell whether connecting is open:", JSON.stringify(said).slice(0, 200));
  return "unknown";
}

/**
 * The list that last passed, else the full one; the Page permissions alone when that is refused. So the list never grows
 * by itself (owner, 2026-12-18; how to grow it: LINKEDIN_SCOPES). A list just refused isn't offered again, also when the
 * second answer is unclear.
 */
async function check(key: string, cfg: { clientId: string; redirectUri: string }, kept: Kept | null): Promise<string[] | null> {
  let scopes = kept?.passed ?? LINKEDIN_SCOPES;
  let unclear = kept?.scopes ?? null;
  let answer = await ask(cfg, scopes);
  if (answer === "closed" && scopes.length > LINKEDIN_PAGE_SCOPES.length) {
    unclear = null;
    answer = await ask(cfg, (scopes = LINKEDIN_PAGE_SCOPES));
  }
  const now = answer === "open" ? scopes : answer === "closed" ? null : unclear;
  const times = answer === "unknown" ? (kept?.unclear ?? 0) + 1 : 0;
  await putTransient(key, { scopes: now, next: Date.now() + (answer === "open" ? OPEN_MS : CLOSED_MS), passed: answer === "open" ? scopes : (kept?.passed ?? null), unclear: times } satisfies Kept, KEEP_MS);
  if (!sharedHealth()) return now;
  if (answer !== "unknown") await endFault("linkedin-unclear");
  else if (!now && times >= UNCLEAR_TIMES) await reportFault("linkedin-unclear");
  return now;
}
/**
 * Health is everyone's on the database, and the answer is about this server's own callback: a developer's machine
 * (next dev) neither raises the fault there nor ends the live site's.
 */
const sharedHealth = () => process.env.NODE_ENV !== "development";

/**
 * LINKEDIN_ENABLED=force, the last resort: connecting is open whatever LinkedIn's answer looks like. It asks for the list
 * that last passed. With none yet, the Page permissions, kept as the list from then on: another one, back on "true",
 * would end the logins made meanwhile.
 * The price: if LinkedIn has since refused that list (an approval cut back), every sign-in fails while this is on. Back
 * on "true", connecting opens again once LinkedIn clearly accepts a list, which is then the kept one.
 */
const forced = () => process.env.LINKEDIN_ENABLED === "force";
/** The app and callback a sign-in would use, and where its answer is kept. */
function where() {
  const cfg = linkedinEnabled() ? providerConfig("LINKEDIN") : null;
  return cfg && { cfg, key: `linkedin-open:${hashToken([cfg.clientId, cfg.redirectUri, ...LINKEDIN_SCOPES].join(" "))}` };
}
/** The last answer alone, for a sentence that mentions connecting: LinkedIn isn't asked. */
export async function linkedinWasOpen(): Promise<boolean> {
  const at = where();
  return !!at && (forced() || !!(await getTransient<Kept>(at.key))?.scopes);
}

/**
 * The permissions a LinkedIn sign-in asks for now, or null while connecting isn't possible (switched off, no keys, not
 * approved, or never clearly answered). LinkedIn is asked at most every 15 minutes while closed or unclear and every
 * hour once open, by one server at a time, when someone opens a page that reads the connections. Kept per app, callback
 * and list, so a developer's machine on the same database never answers for the live site.
 */
export async function linkedinConnectScopes(): Promise<string[] | null> {
  const at = where();
  if (!at) return null;
  const { key, cfg } = at;
  const kept = await getTransient<Kept>(key);
  if (forced()) {
    if (kept?.passed) return kept.passed;
    await putTransient(key, { scopes: null, next: 0, unclear: 0, ...kept, passed: LINKEDIN_PAGE_SCOPES } satisfies Kept, KEEP_MS);
    return LINKEDIN_PAGE_SCOPES;
  }
  const last = kept?.scopes ?? null;
  if ((kept && kept.next > Date.now()) || !(await claimTransient(`${key}:turn`, null, TURN_MS))) return last;
  let timer: NodeJS.Timeout;
  const late = new Promise<string[] | null>((done) => { timer = setTimeout(() => done(last), PAGE_WAIT_MS); });
  const checked = check(key, cfg, kept).catch((e: unknown) => (console.error("[linkedin] connect check not saved", (e as Error)?.name ?? null), last));
  return Promise.race([checked, late]).finally(() => clearTimeout(timer));
}
