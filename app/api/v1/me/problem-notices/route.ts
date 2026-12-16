import { z } from "zod";
import { problemResponse } from "@/server/api/http-error";
import { requestUserId } from "@/server/auth/request-user";
import { prisma } from "@/server/db/prisma";
import { setProblemNotices } from "@/server/notifications/problems";

const unauthorized = () => problemResponse({ type: "https://api.brandpilot/errors/unauthorized", title: "Unauthorized", status: 401, detail: "Sign in required" });

/** Whether the caller is told in the bell when a connection or a sync fails (on at first). */
export async function GET(request: Request) {
  const userId = await requestUserId(request);
  if (!userId) return unauthorized();
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { problemNotices: true } });
  return Response.json({ on: !!user?.problemNotices });
}

/** PUT { on: boolean }: for every workspace and business the caller is in, and nobody else. */
export async function PUT(request: Request) {
  const userId = await requestUserId(request);
  if (!userId) return unauthorized();
  const body = z.object({ on: z.boolean() }).safeParse(await request.json().catch(() => null));
  if (!body.success) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: "on must be true or false" });
  await setProblemNotices(userId, body.data.on);
  return Response.json({ on: body.data.on });
}
