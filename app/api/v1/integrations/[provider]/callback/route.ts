import { auth } from "@/auth";
import { AccessDeniedError } from "@/server/auth/errors";
import { appUrl, hashToken } from "@/server/auth/tokens";
import { prisma } from "@/server/db/prisma";
import { LINKEDIN_SCOPE_ERRORS } from "@/server/integrations/linkedin-api";
import { PROVIDERS, PROVIDER_SLUGS, ProviderError } from "@/server/integrations/providers";
import { kickRunner } from "@/server/jobs/runner";
import { completeConnect, ConnectionError, connectProblemOf, sentBackProblem } from "@/server/services/connections";
import { connectFailed } from "@/server/notifications/problems";
import { reportFault } from "@/server/services/our-faults";
import { CHOOSES, receiveLogin } from "@/server/services/login-choice";
import { readSite } from "@/server/services/site-analytics";
import { ACCOUNT_PROBLEMS, type ConnectFailureId } from "@/shared";

// The connected ad account's first history window runs after the response (kickRunner); give it room to finish.
export const maxDuration = 300;

/** Where the in-app browser hands a connect back to the app (scheme in apps/mobile/app.json). */
const MOBILE_RETURN = "espanda://connect";

/** OAuth redirect target for every provider. Always lands the user back on Settings → Connections. */
export async function GET(request: Request, context: { params: Promise<{ provider: string }> }) {
  const back = (params: Record<string, string>) =>
    Response.redirect(appUrl(`/settings?${new URLSearchParams({ tab: "connections", ...params })}`), 303);
  /** `connectProblem`: the reason's id (account-problems.ts), beside the text an older web shows. */
  const failed = (connectError: string, problem?: ConnectFailureId) => back({ connectError, ...(problem && { connectProblem: problem }) });

  const slug = (await context.params).provider;
  const provider = PROVIDER_SLUGS[slug];
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!provider) return failed("Unknown provider");

  // The provider's reason (access_denied, invalid_scope, …) is only in the URL; keep it for whoever debugs a failed connect.
  // Cut and on one line: anyone can open this address.
  const said = (name: string) => (url.searchParams.get(name) ?? "").replace(/[\p{Cc}\u2028\u2029]+/gu, " ").slice(0, 200);
  const refused = () => console.warn(`[integrations] ${slug} connect refused:`, said("error"), said("error_description"));

  // Started in the app: the in-app browser has no web session, and connecting by state alone would let someone
  // send their own consent link to a victim and get the victim's account on their brand. So the code goes back
  // to the app, which completes with its own token (POST …/integrations/:provider/complete; user must match).
  const started = state ? await prisma.oAuthStateTransaction.findUnique({ where: { stateHash: hashToken(state) }, select: { client: true, provider: true, expiresAt: true } }) : null;
  // The person reads that we're working on it, so we are told. Only for a login really started here, as anyone can open this address.
  if (started?.provider === "LINKEDIN" && started.expiresAt > new Date() && LINKEDIN_SCOPE_ERRORS.includes(said("error"))) await reportFault("linkedin-permissions");
  if (started?.client === "mobile") {
    const ok = code && !url.searchParams.get("error");
    if (!ok) refused();
    return Response.redirect(`${MOBILE_RETURN}?${new URLSearchParams({ provider: slug, ...(ok ? { state: state!, code } : { error: "cancelled" }) })}`, 303);
  }
  if (url.searchParams.get("error") || !code || !state) {
    refused();
    const problem = sentBackProblem(url.searchParams.get("error"));
    await connectFailed({ state, userId: (await auth())?.user?.id, provider, problem });
    // LinkedIn refuses the whole sign-in for a permission our app lacks: not something the person cancelled.
    return failed(provider === "LINKEDIN" && problem === "ours" ? ACCOUNT_PROBLEMS.ours.text : "Connection was cancelled or denied", problem);
  }

  const session = await auth();
  // Signed out mid-connect: sign in, then land back on Connections (the OAuth code is single-use, so they connect again).
  if (!session?.user?.id) return Response.redirect(appUrl(`/login?next=${encodeURIComponent("/settings?tab=connections&connectProblem=connect-signed-out")}`), 303);

  try {
    const login = { provider, state, code, userId: session.user.id };
    const done = CHOOSES[provider] ? await receiveLogin(login) : await completeConnect(login);
    // Nothing is connected yet: Connections opens the list to choose from. The state says which login; it is worth
    // nothing without this person's session.
    if ("choose" in done) return back({ connectLogin: state, provider });
    const { connections, workspaceId, brandId } = done;
    // An ad account's name can be another company's: kept out of the URL (history, logs), the label alone.
    if (provider === "META_ADS") {
      const analytics = "analytics" in done ? done.analytics : undefined;
      if (analytics) kickRunner();
      return back({ connected: PROVIDERS.META_ADS.label, ...(analytics === false && { pick: provider }) }); // not set: Connections asks which one
    }
    // Google Ads' ad account, and Google's website and search site, are chosen after the login, in Connections, which
    // opens the choice (`pick`) while the brand has none that a working login reads.
    const pick = async (kind: "GOOGLE_ADS" | "SEARCH_CONSOLE"): Promise<Record<string, string>> => {
      const sources = await prisma.dataSource.findMany({ where: { workspaceId, brandId, kind, status: { not: "OFF" } }, select: { connectionId: true } });
      const read = sources.flatMap((s) => s.connectionId ?? []);
      return (await prisma.integrationConnection.count({ where: { id: { in: read }, workspaceId, brandId, status: "ACTIVE" } })) ? {} : { pick: provider };
    };
    // Google's and Google Ads' connections are named by the login's email: kept out of the URL (history, logs), the label alone.
    if (provider === "GOOGLE_ADS") return back({ connected: PROVIDERS.GOOGLE_ADS.label, ...(await pick("GOOGLE_ADS")) });
    if (provider === "GOOGLE") return back({ connected: PROVIDERS.GOOGLE.label, ...((await readSite(brandId)) ? await pick("SEARCH_CONSOLE") : { pick: provider }) });
    return back({ connected: connections.map((c) => c.displayName).join(", ") });
  } catch (error) {
    const problem = connectProblemOf(error, provider);
    await connectFailed({ state, userId: session.user.id, provider, problem });
    if (error instanceof ConnectionError) return failed(error.message, problem);
    if (error instanceof ProviderError) {
      // "<status> <provider text>" (e.g. "400 Error validating verification code") is for logs, not people.
      console.error(`[integrations] ${provider} connect failed:`, error.message);
      const raw = /^\d{3} /.test(error.message);
      return failed(raw ? `Couldn't connect ${PROVIDERS[provider].label}. Try again.` : error.message, problem);
    }
    if (error instanceof AccessDeniedError) return failed("You don't have permission to connect accounts for this brand", problem);
    console.error("[integrations] callback failed", error);
    return failed("Something went wrong while connecting. Try again.", problem);
  }
}
