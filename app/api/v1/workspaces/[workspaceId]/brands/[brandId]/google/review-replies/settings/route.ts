import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { invalidBody } from "@/server/api/ai-model-route";
import { toCustomersProblem } from "@/server/customers/problem";
import { readReplySettings, ReplySettingsUpdate, updateReplySettings } from "@/server/google/review-reply-settings";

type Params = { params: Promise<BrandRouteParams> };
const NO_STORE = { "Cache-Control": "private, no-store" };

/** Reply settings: the brand's mode, stars, hold and cap, who consented and when, and the current consent text. */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "inbox.read");
    if (scope instanceof Response) return scope;
    return Response.json({ settings: await readReplySettings(scope) }, { headers: NO_STORE });
  } catch (error) {
    return toCustomersProblem(error);
  }
}

/**
 * A partial, versioned update (owner choice 12: workspace.manage). Consent is `{ consent: true, consentVersion }` only;
 * the server stamps who and when, and any other consent field is a 400. A stale `version` is a 409.
 */
export async function PUT(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "workspace.manage");
    if (scope instanceof Response) return scope;
    const parsed = ReplySettingsUpdate.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return invalidBody(parsed.error);
    return Response.json({ settings: await updateReplySettings(scope, parsed.data) }, { headers: NO_STORE });
  } catch (error) {
    return toCustomersProblem(error);
  }
}
