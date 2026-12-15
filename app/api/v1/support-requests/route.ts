import { problemResponse } from "@/server/api/http-error";
import { supportBody, supportError } from "@/server/api/support-route";
import { isPlatformAdmin } from "@/server/auth/platform-admin";
import { requestUserId } from "@/server/auth/request-user";
import { cleanPagePath } from "@/server/services/activity";
import { createSupportRequest } from "@/server/services/support-requests";
import { cleanText } from "@/server/text";

/** "Report a problem", for anyone signed in (web session or phone token). */
export async function POST(request: Request) {
  try {
    const userId = await requestUserId(request);
    if (!userId) return problemResponse({ type: "https://api.brandpilot/errors/unauthorized", title: "Unauthorized", status: 401, detail: "Sign in required" });
    if (await isPlatformAdmin(userId)) return problemResponse({ type: "https://api.brandpilot/errors/access-denied", title: "Forbidden", status: 403, detail: "Platform admin accounts can't send requests." });
    const body = await supportBody(request);
    if (body instanceof Response) return body;
    const path = cleanPagePath(body.page);
    // A real path has its odd characters escaped; one that doesn't is made up (and Postgres refuses NUL).
    const page = path && cleanText(path, path.length) === path ? path : null;
    await createSupportRequest({ userId, message: body.message, page, workspaceId: body.workspaceId });
    return Response.json({ ok: true });
  } catch (error) {
    return supportError(error);
  }
}
