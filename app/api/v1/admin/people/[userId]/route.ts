import type { AdminPerson } from "@/shared";
import { adminOnly, notFoundResponse, wire } from "@/server/api/admin-route";
import { personDetail, platformLogs, recordPersonView } from "@/server/services/platform-admin";
import { personActions } from "@/server/services/platform-people";

/** Platform admin → one person across the platform: every workspace and project they're in, what the admin can do to the account, and their latest audit entries. Reading it records that the admin opened the person. */
export async function GET(request: Request, context: { params: Promise<{ userId: string }> }) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const { userId } = await context.params;
  const [p, can] = await Promise.all([personDetail(userId), personActions(admin, userId), recordPersonView(userId, admin)]);
  if (!p) return notFoundResponse();
  const audit = (await platformLogs({ kind: "audit", actorIds: [userId] })).rows.slice(0, 15);
  return Response.json(wire({ ...p, ...can, audit }) satisfies AdminPerson);
}
