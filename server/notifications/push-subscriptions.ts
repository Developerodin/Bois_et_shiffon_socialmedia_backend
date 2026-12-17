import { createHash } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/server/db/prisma";
import { enqueueJob } from "@/server/jobs/queue";
import type { WorkflowNoticeEvent } from "@/shared";

/**
 * Browsers that get WORKFLOW notices as a push notification: who subscribed, and the job that sends (web-push.ts).
 * The agent engine loads this through workflow.ts, so it imports neither web-push nor the bell's list.
 */

/** The VAPID key pair, or null while push is off (any of the three missing). */
export function pushKeys() {
  const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: subject } = process.env;
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
}

/** Names a key pair. A subscription only takes pushes signed with the key it was made with, so it stores this. */
export const keyIdOf = (publicKey: string) => createHash("sha256").update(publicKey).digest("hex").slice(0, 16);

/**
 * The key is part of the job type: servers with other keys (or none) can share this database, and a worker puts back a
 * type it doesn't know (releaseJob), so only a worker holding the right key ever sends.
 */
export const PUSH_JOB_PREFIX = "notify.push:";
export const pushJob = (keyId: string) => `${PUSH_JOB_PREFIX}${keyId}`;

const HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com"];
const HOST_SUFFIXES = [".notify.windows.com", ".push.apple.com"];
/** The server posts to this address, so only the browsers' own push services are allowed. */
function isPushService(endpoint: string) {
  if (!URL.canParse(endpoint)) return false;
  const { protocol, username, password, port, hostname } = new URL(endpoint);
  return protocol === "https:" && !username && !password && !port && (HOSTS.includes(hostname) || HOST_SUFFIXES.some((s) => hostname.endsWith(s)));
}
/** What the browser sends when it subscribes: its push address, its public key (an uncompressed P-256 point) and its secret. */
export const PushSubscriptionInput = z.object({
  endpoint: z.string().max(2048).refine(isPushService),
  p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/).refine((s) => Buffer.from(s, "base64url")[0] === 4),
  auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
});

/** Browsers kept per person; another one replaces the least recently registered. */
const MAX_BROWSERS = 5;

/** This browser is now this person's (one that changed hands moves to them), for as long as today's sign-ins last. */
export async function subscribe(userId: string, input: z.infer<typeof PushSubscriptionInput>, keyId: string) {
  await prisma.$transaction(async (tx) => {
    const { sessionVersion } = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { sessionVersion: true } });
    const row = { userId, p256dh: input.p256dh, auth: input.auth, keyId, sessionVersion };
    await tx.pushSubscription.upsert({ where: { endpoint: input.endpoint }, create: { endpoint: input.endpoint, ...row }, update: row });
    const extra = await tx.pushSubscription.findMany({ where: { userId }, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], skip: MAX_BROWSERS, select: { id: true } });
    if (extra.length) await tx.pushSubscription.deleteMany({ where: { id: { in: extra.map((r) => r.id) } } });
  });
}

export async function unsubscribe(userId: string, endpoint: string) {
  await prisma.pushSubscription.deleteMany({ where: { userId, endpoint } });
}

/** The person's browsers that would get a push now: made with this key, and not before their sessions were last ended. */
export async function ownEndpoints(userId: string, keyId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { sessionVersion: true } });
  if (!user) return [];
  const rows = await prisma.pushSubscription.findMany({ where: { userId, keyId, sessionVersion: user.sessionVersion }, select: { endpoint: true } });
  return rows.map((r) => r.endpoint);
}

/** The notices worth a push: someone is needed, or the workflow finished ("drafts"). */
const PUSHED: readonly WorkflowNoticeEvent[] = ["ideas", "plan", "briefs", "drafts", "blocked", "failed", "attention"];

/**
 * Queues the push for notices just written, one job per key among their people's browsers. Needs no keys here: the
 * worker that ran the stage may not be the one that sends. Call it after the notices are committed and outside any
 * transaction: a failed query would abort that transaction. Never throws (also before the table exists): the bell has
 * the notice.
 */
export async function enqueuePush(scope: { workspaceId: string; brandId: string }, event: WorkflowNoticeEvent, notices: { id: string; userId: string }[]): Promise<void> {
  if (!PUSHED.includes(event) || !notices.length) return;
  try {
    const browsers = await prisma.pushSubscription.findMany({ where: { userId: { in: notices.map((n) => n.userId) } }, distinct: ["userId", "keyId"], select: { userId: true, keyId: true } });
    for (const keyId of new Set(browsers.map((b) => b.keyId))) {
      const people = new Set(browsers.filter((b) => b.keyId === keyId).map((b) => b.userId));
      // One try: a second could show the same message twice.
      await enqueueJob({ type: pushJob(keyId), workspaceId: scope.workspaceId, brandId: scope.brandId, payload: { noticeIds: notices.filter((n) => people.has(n.userId)).map((n) => n.id) }, maxAttempts: 1 });
    }
  } catch (e) {
    console.warn("[push] couldn't queue workflow notifications:", (e as { code?: string })?.code ?? (e instanceof Error ? e.name : "unknown error"));
  }
}
