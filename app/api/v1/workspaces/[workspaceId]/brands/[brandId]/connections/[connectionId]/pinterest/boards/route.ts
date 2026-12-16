import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { ProviderError } from "@/server/integrations/providers";
import { createPinterestBoard, PublishRefused, refusalKind } from "@/server/integrations/publishers";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";

const Body = z.object({ name: z.string().trim().min(1, "Give the board a name").max(50, "Board names are at most 50 characters"), privacy: z.enum(["PUBLIC", "SECRET"]) });
const problem = (status: number, detail: string) =>
  problemResponse({ type: "https://api.brandpilot/errors/pinterest-board", title: status === 404 ? "Not found" : "Board not created", status, detail });
const RECONNECT = "Pinterest needs reconnecting: open Connections and reconnect this account.";

/**
 * A new board on a connected Pinterest account, made from the publish panel (publish.execute). 201 { id, name }.
 * A timeout or 5xx is 502 and says the board may exist: Pinterest may have made it before failing to answer.
 */
export async function POST(request: Request, context: { params: Promise<BrandRouteParams & { connectionId: string }> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "publish.execute");
    if (scope instanceof Response) return scope;
    const { connectionId } = await context.params;
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return problem(422, body.error.issues[0]?.message ?? "Invalid board");
    const conn = await prisma.integrationConnection.findFirst({
      where: { id: connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "PINTEREST", status: "ACTIVE" },
    });
    if (!conn) return problem(404, "That Pinterest account isn't connected");
    if (!(await hitRateLimit(`pin-board:${scope.userId}`, 20, 3_600_000)).allowed) return problem(429, "Too many new boards this hour. Try again later.");
    let token: string;
    try {
      token = await accessToken(conn);
    } catch (e) {
      // Nothing was sent yet, so no board can have been made. A fault of ours is the outer catch's.
      if (e instanceof ReconnectNeeded) return problem(409, RECONNECT);
      if (e instanceof ProviderError) return problem(502, "Pinterest didn't answer. Nothing was made. Try again in a minute.");
      throw e;
    }
    try {
      return Response.json(await createPinterestBoard(token, body.data), { status: 201 });
    } catch (e) {
      if (e instanceof PublishRefused && e.message.startsWith("401")) return problem(409, RECONNECT);
      if (e instanceof PublishRefused && e.message.startsWith("429")) return problem(429, "Pinterest is busy. Wait a minute and try again.");
      // Trial access: as a Pin's refusal says it (publishing's REFUSAL), not Pinterest's own text.
      if (refusalKind("PINTEREST", e) === "pinterest-trial") return problem(422, "Pinterest hasn't approved this app for live use yet (Trial access), so it can't make boards. An admin needs Standard access.");
      if (e instanceof PublishRefused) return problem(422, `Pinterest refused the board: ${e.message.replace(/^\d+ /, "")}`);
      return problem(502, "Pinterest didn't answer. Check Pinterest before trying again: the board may have been made.");
    }
  } catch (error) {
    return fromAccessError(error);
  }
}
