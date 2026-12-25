import { z } from "zod";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { fromAccessError, problemResponse, uploadLengthStatus } from "@/server/api/http-error";
import { AccessDeniedError } from "@/server/auth/errors";
import { readPostMessages, sendPostMessage } from "@/server/content/post-messages";
import { PublishingError } from "@/server/services/publishing";
import { cleanMessage, errorLabel } from "@/server/text";
import { SUPPORT_MESSAGE_MAX } from "@/shared";

type Params = { params: Promise<BrandRouteParams & { contentId: string }> };

const base = { text: z.string(), requestId: z.string().min(8).max(100) };
const id = z.string().min(1).max(100);
// Strict: a field this server doesn't know must be refused, never dropped and the message sent to somebody else.
const Body = z.union([z.object(base).strict(), z.object({ ...base, replyTo: id, client: z.boolean() }).strict(), z.object({ ...base, clientId: id }).strict()]);

const invalid = (status: number, detail: string) => problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status, detail });

/** The post's messages, as far as this person may read them. */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    return Response.json(await readPostMessages(scope, (await context.params).contentId));
  } catch (error) {
    return toProblem(error);
  }
}

/** Write to the team, answer, or write to a client first. Answers with the thread. */
export async function POST(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const status = uploadLengthStatus(request, 16 * 1024);
    if (status) return invalid(status, status === 413 ? "That message is too long." : "Send the message with its length.");
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return invalid(400, "This message can't be sent as it is. Reload the page and try again.");
    const text = cleanMessage(body.data.text);
    if (!text) return invalid(400, "Write your message.");
    if (text.length > SUPPORT_MESSAGE_MAX) return invalid(400, `Keep it under ${SUPPORT_MESSAGE_MAX.toLocaleString("en")} characters.`);
    const { sent, thread } = await sendPostMessage(scope, (await context.params).contentId, { ...body.data, text });
    return Response.json(thread, { status: sent ? 201 : 200 });
  } catch (error) {
    return toProblem(error);
  }
}

/** Only an unexpected error's name and code are logged: its text could hold what the person wrote. */
function toProblem(error: unknown) {
  if (error instanceof PublishingError) return problemResponse({ type: "https://api.brandpilot/errors/publishing", title: error.message, status: error.status, detail: error.message, code: error.code });
  if (!(error instanceof AccessDeniedError)) console.error("[post-messages]", errorLabel(error));
  return fromAccessError(error);
}
