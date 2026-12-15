import { problemResponse } from "@/server/api/http-error";
import { supportBody, supportError } from "@/server/api/support-route";
import { isPlatformAdmin } from "@/server/auth/platform-admin";
import { requestUserId } from "@/server/auth/request-user";
import { cleanPagePath } from "@/server/services/activity";
import { createSupportRequest } from "@/server/services/support-requests";
import { cleanText } from "@/server/text";

/** Text Postgres takes as it is: no control characters, no half of a surrogate pair. */
const isClean = (t: string) => t.isWellFormed() && cleanText(t, t.length) === t;

/** "Report a problem", for anyone signed in (web session or phone token). */
export async function POST(request: Request) {
  try {
    const userId = await requestUserId(request);
    if (!userId) return problemResponse({ type: "https://api.brandpilot/errors/unauthorized", title: "Unauthorized", status: 401, detail: "Sign in required" });
    if (await isPlatformAdmin(userId)) return problemResponse({ type: "https://api.brandpilot/errors/access-denied", title: "Forbidden", status: 403, detail: "Platform admin accounts can't send requests." });
    const body = await supportBody(request);
    if (body instanceof Response) return body;
    const path = cleanPagePath(body.page);
    // A real path has its odd characters escaped and our ids have none; anything else is made up.
    const page = path && isClean(path) ? path : null;
    const workspaceId = body.workspaceId && isClean(body.workspaceId) ? body.workspaceId : null;
    await createSupportRequest({ userId, message: body.message, page, workspaceId });
    return Response.json({ ok: true });
  } catch (error) {
    return supportError(error);
  }
}
