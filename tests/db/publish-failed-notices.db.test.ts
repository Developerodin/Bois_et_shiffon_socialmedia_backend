import type { ContentChannel, IntegrationProvider, PublicationStatus } from "@prisma/client";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/auth/request-user", () => ({ requestUserId: async () => null }));
vi.mock("@/server/jobs/runner", async (orig) => ({ ...(await orig<object>()), kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));

import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { PUBLISHERS } from "@/server/integrations/publishers";
import { countUnread, listNotifications } from "@/server/notifications/list";
import { executePublication, onPublishJobLost, packageHash, releaseState } from "@/server/services/publishing";
import { addMember, settingsWorkspace } from "./settings-helpers";

/** A booking that didn't go out: who hears it, once, on every channel. Nothing reaches a platform. */
let ws: string;
let brand: string;
let conn: string;
const p: Record<"admin" | "publisher" | "owner" | "client" | "writer", string> = { admin: "", publisher: "", owner: "", client: "", writer: "" };

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  for (const k of ["LINKEDIN_ENABLED", "X_ENABLED"]) vi.stubEnv(k, "true");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
  const w = await settingsWorkspace("w-publish-failed");
  [ws, brand, p.admin] = [w.ws, w.brandId, w.owner.id];
  await prisma.workspace.update({ where: { id: ws }, data: { xAllowed: true } });
  const roles = { ...w.roles };
  for (const [slug, permissions] of [["t-publisher", ["brand.read", "publish.execute"]], ["t-writer", ["brand.read", "content.create"]]] as const) {
    roles[slug] = (await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions: [...permissions] } })).id;
  }
  for (const [who, role] of [["publisher", "t-publisher"], ["owner", "t-writer"], ["writer", "t-writer"], ["client", "member"]] as const) p[who] = (await addMember(ws, roles, `${who}@publish-failed.test`, role, who)).user.id;
  await prisma.brandMember.create({ data: { workspaceId: ws, brandId: brand, userId: p.client, roleId: w.roles["client-reviewer"]! } });
  conn = (await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "META", externalAccountId: "pg1", displayName: "Page", status: "ACTIVE", scopes: [], connectedByUserId: p.admin, encryptedCredentials: encryptCredentials({ accessToken: "t" }, 1), credentialKeyVersion: 1 },
  })).id;
});
beforeEach(async () => {
  await prisma.notification.deleteMany();
});

const key = () => `${ws}/${brand}/oak.jpg`;
/** A booked post, sealed; booked by the admin, looked after by `owner`. */
async function booked(channel: ContentChannel, provider: IntegrationProvider, o: { connectionId?: string; target?: object; status?: PublicationStatus } = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: `Oak ${channel}`, channel, status: "SCHEDULED", ownerId: p.owner } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: p.writer, body: { hook: "", caption: "Oak.", hashtags: [], photoKeys: [key()] } } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: v.id, verdict: "APPROVED", userId: p.admin, packageHash: packageHash(item, v) } });
  const a = await prisma.publicationAttempt.create({
    data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: v.id, packageHash: packageHash(item, v), connectionId: o.connectionId ?? "gone", provider, target: o.target ?? { media: [key()] }, status: o.status ?? "SCHEDULED", runAt: new Date(), createdByUserId: p.admin },
  });
  return { itemId: item.id, attemptId: a.id };
}
const attempt = (id: string) => prisma.publicationAttempt.findUniqueOrThrow({ where: { id } });
const told = async () => (await prisma.notification.findMany({ where: { kind: "PUBLISH_PROBLEM" } })).map((n) => [Object.keys(p).find((k) => p[k as keyof typeof p] === n.userId), (n.data as { message: string }).message]).sort();
const TEAM = ["admin", "owner", "publisher"];

describe("a post that didn't go out", () => {
  it.each([
    ["FACEBOOK_POST", "META"], ["INSTAGRAM_POST", "INSTAGRAM"], ["LINKEDIN_POST", "LINKEDIN"], ["X_POST", "X"], ["YOUTUBE_VIDEO", "YOUTUBE"],
  ] as const)("%s: whoever booked it, its owner and the publishers hear why, no client and no other writer", async (channel, provider) => {
    const { attemptId } = await booked(channel, provider);
    await executePublication({ attemptId });
    const a = await attempt(attemptId);
    expect(a.status).toBe("FAILED");
    expect(await told()).toEqual(TEAM.map((who) => [who, a.error]));
  });

  it("not confirmed: told too", async () => {
    const real = PUBLISHERS.META!;
    PUBLISHERS.META = async () => { throw new Error("socket hang up"); };
    try {
      const { attemptId } = await booked("FACEBOOK_POST", "META", { connectionId: conn });
      await executePublication({ attemptId });
      const a = await attempt(attemptId);
      expect(a.status).toBe("PENDING_VERIFY");
      expect(await told()).toEqual(TEAM.map((who) => [who, a.error]));
    } finally {
      PUBLISHERS.META = real;
    }
  });

  it("a story that went out in part, its job lost", async () => {
    const { attemptId } = await booked("INSTAGRAM_STORY", "INSTAGRAM", { status: "PUBLISHING", target: { story: true, frames: 2, progress: [{ i: 0, state: "published", mediaId: "m" }] } });
    await onPublishJobLost({ attemptId });
    const a = await attempt(attemptId);
    expect(a.status).toBe("PARTIAL");
    expect(await told()).toEqual(TEAM.map((who) => [who, a.error]));
  });

  it("a job lost before it began, and one lost midway: once each, however often the loss is handled", async () => {
    for (const status of ["SCHEDULED", "PUBLISHING"] as const) {
      await prisma.notification.deleteMany();
      const { attemptId } = await booked("FACEBOOK_POST", "META", { status });
      await onPublishJobLost({ attemptId });
      await onPublishJobLost({ attemptId });
      expect((await told()).map(([who]) => who)).toEqual(TEAM);
    }
  });

  it("the process stopped after the failure was saved: the lost job tells it", async () => {
    const { attemptId } = await booked("FACEBOOK_POST", "META", { status: "FAILED" });
    await prisma.publicationAttempt.update({ where: { id: attemptId }, data: { error: "Why." } });
    await onPublishJobLost({ attemptId });
    expect(await told()).toEqual(TEAM.map((who) => [who, "Why."]));
  });

  it("stuck for ten minutes: told when somebody opens the post", async () => {
    const { itemId, attemptId } = await booked("FACEBOOK_POST", "META", { status: "PUBLISHING" });
    await prisma.$executeRaw`UPDATE "PublicationAttempt" SET "updatedAt" = now() - interval '11 minutes' WHERE id = ${attemptId}`;
    await releaseState({ workspaceId: ws, brandId: brand }, itemId, new Set(["brand.read"]), p.admin);
    expect((await told()).map(([who]) => who)).toEqual(TEAM);
  });

  it("a YouTube upload that is picked up again tells nobody", async () => {
    const { attemptId } = await booked("YOUTUBE_VIDEO", "YOUTUBE", { status: "PUBLISHING", target: { youtube: { session: "s", resumes: 0 } } });
    await onPublishJobLost({ attemptId });
    expect((await attempt(attemptId)).status).toBe("PUBLISHING");
    expect(await told()).toEqual([]);
  });

  it("a cancelled booking tells nobody", async () => {
    const { attemptId } = await booked("FACEBOOK_POST", "META", { status: "CANCELLED" });
    await executePublication({ attemptId });
    await onPublishJobLost({ attemptId });
    expect(await told()).toEqual([]);
  });

  it("a notice that can't be written changes nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spy = vi.spyOn(prisma.notification, "createMany").mockRejectedValue(new Error("down"));
    const { attemptId } = await booked("FACEBOOK_POST", "META");
    await executePublication({ attemptId });
    spy.mockRestore();
    expect((await attempt(attemptId)).status).toBe("FAILED");
  });

  it("the line and its number go once the post is out, also by hand", async () => {
    const { itemId, attemptId } = await booked("FACEBOOK_POST", "META");
    await executePublication({ attemptId });
    const seen = async () => [await countUnread(p.publisher, ws), (await listNotifications(p.publisher, ws)).notifications.length];
    expect(await seen()).toEqual([1, 1]);
    for (const status of ["PUBLISHED", "REVIEWED"] as const) {
      await prisma.contentItem.update({ where: { id: itemId }, data: { status } });
      expect(await seen()).toEqual([0, 0]);
    }
    // A notice that names no post stays as it is.
    await prisma.notification.create({ data: { kind: "PUBLISH_PROBLEM", workspaceId: ws, brandId: brand, userId: p.publisher, data: { message: "x" }, dedupeKey: "no-post" } });
    expect(await seen()).toEqual([1, 1]);
  });
});
