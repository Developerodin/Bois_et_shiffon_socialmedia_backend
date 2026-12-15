import { z } from "zod";
import { fromAccessError, problemResponse, uploadLengthStatus } from "@/server/api/http-error";
import { accountErrorResponse, invalid } from "@/server/api/workspace-route";
import { cleanMessage } from "@/server/text";
import { SUPPORT_MESSAGE_MAX } from "@/shared";

const Body = z.object({ message: z.string(), page: z.string().nullish(), workspaceId: z.string().nullish() });

/** What both routes for support requests read: the cleaned message and what came with it, or the refusal. */
export async function supportBody(request: Request): Promise<z.infer<typeof Body> | Response> {
  const status = uploadLengthStatus(request, 16 * 1024);
  if (status) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status, detail: status === 413 ? "That message is too long." : "Send the message with its length." });
  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return invalid("Write what happened.");
  const message = cleanMessage(body.data.message);
  if (!message) return invalid("Write what happened.");
  if (message.length > SUPPORT_MESSAGE_MAX) return invalid(`Keep it under ${SUPPORT_MESSAGE_MAX.toLocaleString("en")} characters.`);
  return { ...body.data, message };
}

/** Only the error's name and code are logged: its text or its arguments could hold what the person wrote. */
export function supportError(error: unknown) {
  const refusal = accountErrorResponse(error);
  if (refusal) return refusal;
  console.error("[support] message not saved:", error instanceof Error ? error.name : typeof error, (error as { code?: unknown } | null)?.code ?? "");
  return fromAccessError(error);
}
