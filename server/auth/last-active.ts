import { prisma } from "@/server/db/prisma";

const HOUR_MS = 60 * 60_000;

/**
 * Records that this member used this workspace (Members' "Last active"), at most once an hour. Called by the workspace
 * guards with the member row they read anyway, so a fresh row costs nothing: no query at all.
 * Failure modes: at most one UPDATE per member per hour, plus a no-op for each other stale request in the same burst
 * (the WHERE repeats the hourly check, so only the first matches). Not awaited; a failed write is logged and the
 * request is unaffected. Raw SQL so updatedAt doesn't move. The DB clock (now()) decides what is stale in the write.
 * EC2's old code never writes it: activity served by EC2 doesn't show until EC2 runs this code.
 * There is no impersonation or support session in this app; if one is added, it must not call this.
 */
export function touchLastActive(member: { id: string; lastActiveAt?: Date | null }, now = Date.now()) {
  if (member.lastActiveAt && now - member.lastActiveAt.getTime() < HOUR_MS) return;
  try {
    prisma
      .$executeRaw`UPDATE "WorkspaceMember" SET "lastActiveAt" = now() WHERE "id" = ${member.id} AND ("lastActiveAt" IS NULL OR "lastActiveAt" < now() - interval '1 hour')`
      .catch((error: unknown) => console.error("lastActiveAt write failed", error));
  } catch (error) {
    console.error("lastActiveAt write failed", error);
  }
}
