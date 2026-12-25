import { NotificationKind } from "@prisma/client";
import { z } from "zod";
import { problemResponse } from "@/server/api/http-error";
import { markRead, notificationRoute } from "@/server/notifications/list";
import { GROUPED_POST_EVENTS } from "@/shared";

const Body = z.union([
  z.object({ ids: z.array(z.string().min(1).max(100)).min(1).max(100) }),
  z.object({ all: z.literal(true) }),
  // A bell group: one kind on one business (a WORKFLOW group: on one workflow), up to (and including) its newest notice the bell showed.
  // A WORKFLOW group must name its workflow: without it the read would clear every workflow notice on the business. A
  // POST_NOTICE group must name its event, or it would clear a colleague's message too.
  z.object({
    group: z
      .object({ kind: z.enum(NotificationKind), brandId: z.string().min(1).max(100), upTo: z.iso.datetime(), workflowId: z.string().min(1).max(100).optional(), event: z.enum(GROUPED_POST_EVENTS).optional() })
      .refine((g) => g.kind !== "WORKFLOW" || g.workflowId !== undefined, { message: "Name the workflow whose notices to mark read." })
      .refine((g) => g.kind !== "POST_NOTICE" || g.event !== undefined, { message: "Name the event whose notices to mark read." }),
  }),
]);

/** Mark some (`ids`), a bell group (`group`) or all of the caller's notifications in the current workspace read. `?problems=1`: as the list's, for `all`. */
export async function POST(request: Request) {
  return notificationRoute(request, async (userId, workspaceId) => {
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: body.error.issues[0]?.message });
    return Response.json({ updated: await markRead(userId, workspaceId, "ids" in body.data ? body.data.ids : "group" in body.data ? body.data.group : "all", new URL(request.url).searchParams.get("problems") === "1") });
  });
}
