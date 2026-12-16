import { listNotifications, notificationRoute } from "@/server/notifications/list";

/**
 * The latest notifications in the current workspace (X-Workspace-Id), 20 a page, about tasks the caller can see.
 * `?problems=1`: with the ACCOUNT_PROBLEM ones, for a client that can show them.
 */
export async function GET(request: Request) {
  const q = new URL(request.url).searchParams;
  return notificationRoute(request, async (userId, workspaceId) =>
    Response.json(await listNotifications(userId, workspaceId, q.get("cursor") ?? undefined, q.get("problems") === "1")),
  );
}
