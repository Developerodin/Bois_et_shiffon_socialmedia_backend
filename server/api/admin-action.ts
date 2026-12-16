import type { AdminPersonActionResult } from "@/shared";
import { adminOnly } from "@/server/api/admin-route";
import { problemResponse } from "@/server/api/http-error";
import { accountErrorResponse } from "@/server/api/workspace-route";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";

/** Changes to customers' accounts and plans an admin can make an hour, all kinds together: a brake on a stolen session. */
const ACTIONS_PER_HOUR = 30;

/** adminOnly for a route that changes an account or a plan: counts the try, and answers 429 past the limit. */
export async function adminAction(request: Request): Promise<string | Response> {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const { allowed } = await hitRateLimit(limitKey("admin:people", admin), ACTIONS_PER_HOUR, 3_600_000);
  if (allowed) return admin;
  return problemResponse({ type: "https://api.brandpilot/errors/rate-limited", title: "Too many requests", status: 429, detail: `You've made ${ACTIONS_PER_HOUR} changes in the last hour. Try again later.` });
}

/** `{ ok: true }`, with what `run` adds to it, once the action is done, or the problem it was refused with (AccountFlowError). */
export async function actionResult(run: () => Promise<Omit<AdminPersonActionResult, "ok"> | void>): Promise<Response> {
  let more: Omit<AdminPersonActionResult, "ok"> | void;
  try {
    more = await run();
  } catch (error) {
    const refused = accountErrorResponse(error);
    if (refused) return refused;
    throw error;
  }
  return Response.json({ ok: true, ...(more ?? {}) } satisfies AdminPersonActionResult);
}
