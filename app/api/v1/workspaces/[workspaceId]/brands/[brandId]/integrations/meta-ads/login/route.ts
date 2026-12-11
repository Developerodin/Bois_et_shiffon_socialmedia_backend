import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { AccessDeniedError, BrandArchivedError } from "@/server/auth/errors";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { cancelMetaAdsLogin, ChoiceRefused, listMetaAdsLogin, LoginGone, saveMetaAdsChoice } from "@/server/services/meta-ads-login";

/**
 * A Meta Ads login waiting for its accounts to be chosen (server/services/meta-ads-login.ts), named by the connect's
 * state. GET lists its accounts, POST saves the choice, DELETE cancels. integrations.manage, and only the person who
 * logged in, on the brand they started from; its token is in no answer. 410: the login is gone, connect again.
 */
type Context = { params: Promise<BrandRouteParams> };

const State = z.string().min(1).max(200);
const AccountId = z.string().min(1).max(100);
const Body = z
  .object({
    state: State,
    accountIds: z.array(AccountId).max(2000),
    disconnect: z.array(z.object({ id: AccountId, updatedAt: z.string().datetime() }).strict()).max(2000),
  })
  .strict();

const invalid = () => problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 422 });

async function authorize(request: Request, context: Context) {
  const scope = await authorizeBrandRoute(request, context.params, "integrations.manage");
  if (scope instanceof Response) return scope;
  // Reads and saves share it: enough to refresh and retry, too few to guess a state or hammer the save.
  if (request.method !== "DELETE" && !(await hitRateLimit(`meta-ads:login:${scope.brandId}:${scope.userId}`, 30, 60_000)).allowed) {
    return problemResponse({ type: "https://api.brandpilot/errors/rate-limited", title: "Slow down", status: 429, detail: "Too many tries. Wait a minute and try again." });
  }
  return { workspaceId: scope.workspaceId, brandId: scope.brandId, userId: scope.userId };
}

function problem(error: unknown) {
  if (error instanceof LoginGone) {
    return problemResponse({ type: "https://api.brandpilot/errors/connect-expired", title: "Login expired", status: 410, detail: "This Meta login has expired or was already used. Connect again to choose your accounts." });
  }
  if (error instanceof ChoiceRefused) {
    return problemResponse({ type: `https://api.brandpilot/errors/${error.status === 409 ? "conflict" : "validation"}`, title: "Not saved", status: error.status, detail: error.message });
  }
  // By class only: a database error's text can quote what was being saved.
  if (!(error instanceof AccessDeniedError) && !(error instanceof BrandArchivedError)) console.error("[meta-ads] login choice failed", error instanceof Error ? error.name : "error");
  return fromAccessError(error);
}

export async function GET(request: Request, context: Context) {
  try {
    const scope = await authorize(request, context);
    if (scope instanceof Response) return scope;
    const state = State.safeParse(new URL(request.url).searchParams.get("state"));
    if (!state.success) return invalid();
    return Response.json(await listMetaAdsLogin(scope, state.data));
  } catch (error) {
    return problem(error);
  }
}

/** `{ state, accountIds, disconnect: [{ id, updatedAt }] }` → `{ connected, kept, disconnected }` counts. */
export async function POST(request: Request, context: Context) {
  try {
    const scope = await authorize(request, context);
    if (scope instanceof Response) return scope;
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return invalid();
    const { state, accountIds, disconnect } = body.data;
    return Response.json(await saveMetaAdsChoice(scope, state, { accountIds, disconnect: disconnect.map((d) => ({ id: d.id, updatedAt: new Date(d.updatedAt) })) }));
  } catch (error) {
    return problem(error);
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    const scope = await authorize(request, context);
    if (scope instanceof Response) return scope;
    const state = State.safeParse(new URL(request.url).searchParams.get("state"));
    if (!state.success) return invalid();
    await cancelMetaAdsLogin(scope, state.data);
    return new Response(null, { status: 204 });
  } catch (error) {
    return problem(error);
  }
}
