import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { ShortenInput, shortenText } from "@/server/content/shorten";
import { PublishingError } from "@/server/services/publishing";

// A wrong answer is asked again and a model that is down has a backup; give the calls room to finish.
export const maxDuration = 300;

/** A text shortened for one channel (New post, Add channel). It only returns text; nothing is saved. */
export async function POST(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    const parsed = ShortenInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: parsed.error.issues[0]?.message });
    return Response.json(await shortenText(scope, parsed.data));
  } catch (error) {
    if (error instanceof PublishingError) return problemResponse({ type: "https://api.brandpilot/errors/publishing", title: error.message, status: error.status, detail: error.message, code: error.code });
    return fromAccessError(error);
  }
}
