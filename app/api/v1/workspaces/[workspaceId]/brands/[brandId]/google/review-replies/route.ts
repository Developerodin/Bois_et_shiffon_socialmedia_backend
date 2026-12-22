import { problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { toCustomersProblem } from "@/server/customers/problem";
import { listReplies, REPLY_GROUPS, type ReplyGroup } from "@/server/google/review-reply-queue";

type Params = { params: Promise<BrandRouteParams> };
const NO_STORE = { "Cache-Control": "private, no-store" };

/** The reply queue: `?status=queue` (default), `sent` or `problems`, with the live review texts merged in. */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "inbox.read");
    if (scope instanceof Response) return scope;
    const asked = new URL(request.url).searchParams.get("status") ?? "queue";
    if (!(REPLY_GROUPS as readonly string[]).includes(asked)) {
      return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid status", status: 400, detail: "status must be queue, sent or problems." });
    }
    return Response.json(await listReplies(scope, asked as ReplyGroup), { headers: NO_STORE });
  } catch (error) {
    return toCustomersProblem(error);
  }
}
