import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { invalidBody } from "@/server/api/ai-model-route";
import { toCustomersProblem } from "@/server/customers/problem";
import { editReply, EditBody } from "@/server/google/review-reply-queue";

type Params = { params: Promise<BrandRouteParams & { id: string }> };

/** Edit a queued reply `{ draft, attempt }`: saved as DRAFTED, so it needs a new Approve. 409 when the row moved on. */
export async function PATCH(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "publish.execute");
    if (scope instanceof Response) return scope;
    const parsed = EditBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return invalidBody(parsed.error);
    await editReply(scope, (await context.params).id, parsed.data);
    return new Response(null, { status: 204 });
  } catch (error) {
    return toCustomersProblem(error);
  }
}
