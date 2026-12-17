import "server-only";
import { Prisma } from "@prisma/client";
import { sendNotification } from "web-push";
import { z } from "zod";
import { authConfig } from "@/auth.config";
import { prisma } from "@/server/db/prisma";
import { keyIdOf, pushKeys } from "@/server/notifications/push-subscriptions";
import type { WorkflowNoticeData } from "@/server/notifications/workflow";
import { visibleNotificationsSql } from "@/server/tasks/access";

const MAX_AGE_MS = 60 * 60_000;
const TTL_SECS = 24 * 60 * 60;

/**
 * What a push says, or null for an event that sends none. It can show on a locked screen: the business's name and a
 * count, never a post's text. The bell words the same events for itself (web: lib/workflow-progress.ts).
 */
export function pushText(event: string, count: number, business: string): string | null {
  const drafts = `${count} ${count === 1 ? "draft" : "drafts"}`;
  const text =
    event === "ideas" ? "ideas are waiting for your approval"
    : event === "plan" ? "a plan is waiting for your approval"
    : event === "briefs" ? "briefs are waiting for your approval"
    : event === "drafts" ? `the workflow is finished${count > 0 ? `. ${drafts} ${count === 1 ? "is" : "are"} waiting for approval` : ""}`
    : event === "blocked" ? `${drafts} ${count === 1 ? "needs" : "need"} fixes before approval`
    : event === "failed" ? "a workflow step failed"
    : event === "attention" ? "a workflow stopped and needs your attention"
    : null;
  return text && `${[...business].slice(0, 60).join("")}: ${text}`;
}

/** Still unread and still visible by the bell's own rule (visibleNotificationsSql; list.ts itself would pull the website's sign-in code into the worker). */
async function stillUnread(n: { id: string; userId: string; workspaceId: string }) {
  const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT n.id FROM "Notification" n LEFT JOIN "Task" t ON t.id = n."taskId"
    WHERE n.id = ${n.id} AND n."readAt" IS NULL AND ${await visibleNotificationsSql(n.userId, n.workspaceId)}`);
  return rows.length === 1;
}

const Payload = z.object({ noticeIds: z.array(z.string().min(1)).min(1) });

/**
 * Sends the notices' pushes. Everything is asked again at this moment: still unread, at most an hour old, still
 * visible in the person's bell, the account active, and each browser subscribed under the current key and sign-ins, and
 * heard from (registered again by the website, once a day) within a session's life: one whose session expired goes quiet.
 * A failed send is logged, not retried (the bell has the notice); a browser the push service says is gone is forgotten.
 * shortcut: sends everything at once, batch it when one notice reaches hundreds of browsers.
 */
export async function runPush(payload: unknown): Promise<void> {
  const { noticeIds } = Payload.parse(payload);
  const keys = pushKeys();
  if (!keys) return;
  const notices = await prisma.notification.findMany({
    where: { id: { in: noticeIds }, kind: "WORKFLOW", readAt: null, createdAt: { gte: new Date(Date.now() - MAX_AGE_MS) }, user: { status: "ACTIVE", deletedAt: null } },
    select: { id: true, userId: true, workspaceId: true, brandId: true, workflowId: true, data: true, brand: { select: { displayName: true } }, user: { select: { sessionVersion: true } } },
  });
  const keyId = keyIdOf(keys.publicKey);
  const heardSince = new Date(Date.now() - authConfig.session.maxAge * 1000);
  const sends: { browser: { id: string; endpoint: string; p256dh: string; auth: string }; topic: string; body: string }[] = [];
  for (const n of notices) {
    const data = n.data as WorkflowNoticeData | null;
    const title = data && pushText(data.event, data.count, n.brand.displayName);
    if (!title || !n.workflowId || !(await stillUnread(n))) continue;
    const body = JSON.stringify({ title, workspace: n.workspaceId, brand: n.brandId, workflow: n.workflowId });
    const browsers = await prisma.pushSubscription.findMany({ where: { userId: n.userId, keyId, sessionVersion: n.user.sessionVersion, updatedAt: { gte: heardSince } }, select: { id: true, endpoint: true, p256dh: true, auth: true } });
    for (const browser of browsers) sends.push({ browser, topic: n.workflowId, body });
  }
  await Promise.allSettled(sends.map(async ({ browser: { id, endpoint, p256dh, auth }, topic, body }) => {
    try {
      await sendNotification({ endpoint, keys: { p256dh, auth } }, body, { vapidDetails: keys, TTL: TTL_SECS, urgency: "normal", topic, timeout: 10_000 });
    } catch (e) {
      const { statusCode, code } = e as { statusCode?: number; code?: string };
      if (statusCode === 404 || statusCode === 410) await prisma.pushSubscription.deleteMany({ where: { id } });
      // Never the endpoint (a secret address), the keys or the text.
      else console.warn(`[push] ${new URL(endpoint).hostname} didn't take a notification:`, statusCode ?? code ?? "no answer");
    }
  }));
}
