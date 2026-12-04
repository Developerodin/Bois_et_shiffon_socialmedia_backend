import { z } from "zod";
import { fromAccessError } from "@/server/api/http-error";
import { accountErrorResponse, invalid } from "@/server/api/workspace-route";
import { sendInvitationCode } from "@/server/services/accounts";

const Body = z.object({ token: z.string().min(10).max(200) });

/** Emails the invited address a code; creating an account from the invite needs it (acceptInvitation). */
export async function POST(request: Request) {
  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return invalid("Invalid request");
  try {
    await sendInvitationCode(body.data.token, request);
    return Response.json({ ok: true });
  } catch (error) {
    return accountErrorResponse(error) ?? fromAccessError(error);
  }
}
