import { ContentChannel } from "@prisma/client";
import { z } from "zod";
import { CAPTION_STORAGE_MAX } from "@/shared";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { YouTubeEdit } from "@/server/youtube/edit-input";
import { previewState, unsavedPreview } from "@/server/services/post-preview";
import { PublishingError } from "@/server/services/publishing";

type Params = { params: Promise<BrandRouteParams & { contentId: string }> };

const text = (max: number) => z.string().max(max).default("");
const list = (items: number, max: number) => z.array(z.string().max(max)).max(items).default([]);
/** The editor's unsaved body, held to the edit action's limits (keys only: never a link; the server signs its own). */
const Unsaved = z.object({
  /** The type chosen in the editor (unsavedPreview). */
  channel: z.enum(ContentChannel).optional(),
  body: z.object({
    hook: text(500), caption: z.string().max(CAPTION_STORAGE_MAX).default(""), hashtags: list(30, 100), slides: list(20, 1000), script: list(30, 1000),
    pinTitle: text(200), altText: text(1000), pinLink: z.string().max(2000).optional(), photoKeys: z.array(z.string().max(300)).max(10).optional(), videoKey: z.string().min(1).max(300).optional(),
    // A YouTube post's settings, as the edit action takes them (merged over the saved ones as saving merges them).
    youtube: YouTubeEdit.optional(),
  }),
});

const invalid = (title: string) => problemResponse({ type: "https://api.brandpilot/errors/validation", title, status: 400 });
const problem = (error: unknown) =>
  error instanceof PublishingError
    ? problemResponse({ type: "https://api.brandpilot/errors/publishing", title: error.message, status: error.status, detail: error.message, code: error.code })
    : fromAccessError(error);

/** The Post Preview's read of one saved version (`?v=` a positive integer, else the latest). Read only. */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const { contentId } = await context.params;
    const raw = new URL(request.url).searchParams.get("v");
    if (raw !== null && !/^[1-9]\d{0,5}$/.test(raw)) return invalid("Invalid version");
    return Response.json(await previewState(scope, contentId, scope.perms, raw === null ? undefined : Number(raw)));
  } catch (error) {
    return problem(error);
  }
}

/** The editor's unsaved draft, previewed (content.create, as editing). Nothing is saved. */
export async function POST(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    const parsed = Unsaved.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      const long = parsed.error.issues.some((i) => i.code === "too_big" && i.path.join(".") === "body.caption");
      return invalid(long ? `The text takes ${CAPTION_STORAGE_MAX} characters at most.` : "Something in this draft can't be previewed.");
    }
    const { contentId } = await context.params;
    return Response.json(await unsavedPreview(scope, contentId, scope.perms, parsed.data.body, parsed.data.channel));
  } catch (error) {
    return problem(error);
  }
}
