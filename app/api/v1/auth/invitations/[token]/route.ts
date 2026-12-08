import { fromAccessError } from "@/server/api/http-error";
import { accountErrorResponse } from "@/server/api/workspace-route";
import { requestUserId } from "@/server/auth/request-user";
import { previewInvitation } from "@/server/services/accounts";

export async function GET(request: Request, context: { params: Promise<{ token: string }> }) {
  try {
    return Response.json(await previewInvitation((await context.params).token, await requestUserId(request)));
  } catch (error) {
    return accountErrorResponse(error) ?? fromAccessError(error);
  }
}
