import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { invalidBody } from "@/server/api/ai-model-route";
import { toCustomersProblem } from "@/server/customers/problem";
import { skipReply, AttemptBody } from "@/server/google/review-reply-queue";

type Params = { params: Promise<BrandRouteParams & { id: string }> };

/** Skip a reply `{ attempt }`: the app won't reply to this review; its text is cleared. 409 when the row moved on. */
export async function POST(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "publish.execute");
    if (scope instanceof Response) return scope;
    const parsed = AttemptBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return invalidBody(parsed.error);
    await skipReply(scope, (await context.params).id, parsed.data);
    return new Response(null, { status: 204 });
  } catch (error) {
    return toCustomersProblem(error);
  }
}
