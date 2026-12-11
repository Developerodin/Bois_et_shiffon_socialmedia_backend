import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { AccessDeniedError, BrandArchivedError } from "@/server/auth/errors";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { notifyDisconnected } from "@/server/content/disconnected";
import { kickRunner } from "@/server/jobs/runner";
import { cancelLogin, ChoiceRefused, listLogin, LoginGone, saveChoice } from "@/server/services/login-choice";

/**
 * A login waiting for its accounts to be chosen (server/services/login-choice.ts), named by the connect's
 * state. GET lists its accounts, POST saves the choice, DELETE cancels. integrations.manage, and only the person who
 * logged in, on the brand they started from; its tokens are in no answer. 410: the login is gone, connect again.
 */
// The chosen ad account's first history window runs after the response (kickRunner); give it room to finish.
export const maxDuration = 300;

type Context = { params: Promise<BrandRouteParams> };

const State = z.string().min(1).max(200);
const AccountId = z.string().min(1).max(100);
const Body = z
  .object({
    state: State,
    accountIds: z.array(AccountId).max(2000),
    disconnect: z.array(z.object({ id: AccountId, updatedAt: z.string().datetime() }).strict()).max(2000),
    analytics: AccountId.optional(),
  })
  .strict();

const invalid = () => problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 422 });

async function authorize(request: Request, context: Context) {
  const scope = await authorizeBrandRoute(request, context.params, "integrations.manage");
  if (scope instanceof Response) return scope;
  // Reads and saves share it: enough to refresh and retry, too few to guess a state or hammer the save.
  if (request.method !== "DELETE" && !(await hitRateLimit(`connections:login:${scope.brandId}:${scope.userId}`, 30, 60_000)).allowed) {
    return problemResponse({ type: "https://api.brandpilot/errors/rate-limited", title: "Slow down", status: 429, detail: "Too many tries. Wait a minute and try again." });
  }
  return { workspaceId: scope.workspaceId, brandId: scope.brandId, userId: scope.userId };
}

function problem(error: unknown) {
  if (error instanceof LoginGone) {
    return problemResponse({ type: "https://api.brandpilot/errors/connect-expired", title: "Login expired", status: 410, detail: "This login has expired or was already used. Connect again to choose your accounts." });
  }
  if (error instanceof ChoiceRefused) {
    return problemResponse({ type: `https://api.brandpilot/errors/${error.status === 409 ? "conflict" : "validation"}`, title: "Not saved", status: error.status, detail: error.message });
  }
  // By class only: a database error's text can quote what was being saved.
  if (!(error instanceof AccessDeniedError) && !(error instanceof BrandArchivedError)) console.error("[connections] login choice failed", error instanceof Error ? error.name : "error");
  return fromAccessError(error);
}

export async function GET(request: Request, context: Context) {
  try {
    const scope = await authorize(request, context);
    if (scope instanceof Response) return scope;
    const state = State.safeParse(new URL(request.url).searchParams.get("state"));
    if (!state.success) return invalid();
    return Response.json(await listLogin(scope, state.data));
  } catch (error) {
    return problem(error);
  }
}

/** `{ state, accountIds, disconnect: [{ id, updatedAt }], analytics? }` → `{ connected, kept, disconnected, cancelledPosts, analytics? }` (saveChoice). */
export async function POST(request: Request, context: Context) {
  try {
    const scope = await authorize(request, context);
    if (scope instanceof Response) return scope;
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return invalid();
    const { state, accountIds, disconnect, analytics } = body.data;
    const saved = await saveChoice(scope, state, { accountIds, disconnect: disconnect.map((d) => ({ id: d.id, updatedAt: new Date(d.updatedAt) })), analytics });
    if (saved.analytics) kickRunner();
    // As the Disconnect button does: whoever can reconnect hears that future posts on this channel can't go out.
    if (saved.disconnected) await notifyDisconnected(new Date(), scope).catch(() => 0);
    return Response.json(saved);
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
    await cancelLogin(scope, state.data);
    return new Response(null, { status: 204 });
  } catch (error) {
    return problem(error);
  }
}
