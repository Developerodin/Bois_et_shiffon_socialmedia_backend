import { z } from "zod";
import { invalid, workspaceHandler } from "@/server/api/workspace-route";
import { kickRunner } from "@/server/jobs/runner";
import { prisma } from "@/server/db/prisma";
import { createInvitation, inviteEmailStatuses } from "@/server/services/accounts";
import { INVITATION_STATUSES, invitationById, listInvitations } from "@/server/services/workspace-admin";

// Queued work runs after the response (kickRunner); give it room to finish.
export const maxDuration = 300;

const PageQuery = z.object({
  page: z.coerce.number().int().min(1).max(10_000),
  status: z.enum(INVITATION_STATUSES).optional(),
  q: z.string().trim().max(120).optional(),
});

/** Without ?page= the list older clients know (up to 200); with it one page, the status counts and the search. */
export const GET = workspaceHandler("invitations.manage", async (req, { workspaceId }) => {
  const params = new URL(req.url).searchParams;
  // The invite dialog's role list: inviting doesn't require roles.read.
  const roles = prisma.role.findMany({
    where: { workspaceId, scope: "WORKSPACE" },
    orderBy: [{ isSystem: "desc" }, { createdAt: "asc" }],
    select: { id: true, slug: true, name: true },
  });
  if (params.has("page")) {
    const query = PageQuery.safeParse(Object.fromEntries(params));
    if (!query.success) return invalid("Invalid page, status or search");
    const [page, roleList] = await Promise.all([listInvitations(workspaceId, query.data), roles]);
    return Response.json({ ...page, roles: roleList });
  }
  const invitations = await listInvitations(workspaceId);
  const [emails, roleList] = await Promise.all([inviteEmailStatuses(invitations.filter((i) => i.status === "PENDING")), roles]);
  return Response.json({
    invitations: invitations.map((i) => ({ ...i, emailStatus: emails.get(i.id) ?? null })),
    roles: roleList,
  });
});

export const POST = workspaceHandler("invitations.manage", async (req, { workspaceId, userId }) => {
  const body = z
    .object({ email: z.string().trim().email(), roleId: z.string().min(1) })
    .safeParse(await req.json().catch(() => null));
  if (!body.success) return invalid("A valid email and role are required");
  const { invitation, inviteUrl, emailDelivery } = await createInvitation({
    workspaceId,
    email: body.data.email,
    roleId: body.data.roleId,
    invitedByUserId: userId,
  });
  kickRunner();
  return Response.json({ invitation: await invitationById(workspaceId, invitation.id), inviteUrl, emailDelivery }, { status: 201 });
});
