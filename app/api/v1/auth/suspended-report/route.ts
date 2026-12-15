import { problemResponse } from "@/server/api/http-error";
import { supportBody, supportError } from "@/server/api/support-route";
import { clientIp } from "@/server/auth/rate-limit";
import { clearReportCookie, suspendedReporter } from "@/server/auth/suspended-report";
import { createSupportRequest } from "@/server/services/support-requests";

/**
 * A suspended person's message. Its own route, because one browser can hold another account's session beside the ticket:
 * a shared one would have to guess whose message it is. The ticket is checked before any limit counts.
 */
export async function POST(request: Request) {
  try {
    const reporter = await suspendedReporter();
    if (!reporter) return problemResponse({ type: "https://api.brandpilot/errors/unauthorized", title: "Unauthorized", status: 401, detail: "For your safety this form closes after 30 minutes. Sign in again to send your message." });
    if (reporter.active) return problemResponse({ type: "https://api.brandpilot/errors/account", title: "Conflict", status: 409, detail: "Your account works again. Sign in to continue." });
    const body = await supportBody(request);
    if (body instanceof Response) return body;
    await createSupportRequest({ userId: reporter.id, message: body.message, ip: clientIp(request) });
    await clearReportCookie();
    return Response.json({ ok: true });
  } catch (error) {
    return supportError(error);
  }
}
