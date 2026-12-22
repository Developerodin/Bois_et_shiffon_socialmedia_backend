import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { invalidBody } from "@/server/api/ai-model-route";
import { toCustomersProblem } from "@/server/customers/problem";
import { replyToReview, ReplyRequest } from "@/server/google/business";

type Params = { params: Promise<BrandRouteParams & { reviewId: string }> };

/**
 * "Post reply": the person's own tap publishes their (edited) reply on Google. 200 `{ reply }`; 202 `{ pending }` when
 * Google didn't confirm; 409 while the app is drafting or posting a reply to this review.
 */
export async function PUT(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "publish.execute");
    if (scope instanceof Response) return scope;
    const parsed = ReplyRequest.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return invalidBody(parsed.error);
    const body = parsed.data;
    const out = await replyToReview(scope, (await context.params).reviewId, body.comment);
    // Sent, but Google didn't confirm: the app checks it in a few minutes (review-replies.ts).
    if ("pending" in out) return Response.json({ reply: null, pending: true, detail: "Sent. Google didn't confirm yet; we'll check in a few minutes." }, { status: 202 });
    return Response.json(out);
  } catch (error) {
    return toCustomersProblem(error);
  }
}
