import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import type { ContentChannel, ContentStatus } from "@prisma/client";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { prisma } from "@/server/db/prisma";
import { packageHash, releaseState } from "@/server/services/publishing";

/** Renaming a post through the real brand guard: only the name inside the app changes, never what is sent. */
let ws: string;
let brand: string;
let other: string;
const users: Record<string, string> = {};
const as = (slug: string) => (who.userId = users[slug]!);

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-rename" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  for (const [slug, permissions] of Object.entries({ editor: ["brand.read", "content.create"], approver: ["brand.read", "content.approve", "publish.execute"] })) {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } });
    const u = await prisma.user.create({ data: { email: `${slug}@rename.test`, name: slug } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
    users[slug] = u.id;
  }
});
beforeEach(() => as("editor"));

const words = (over: object = {}) => ({ hook: "", caption: "Oak.", hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [], ...over });
const post = async (o: { channel?: ContentChannel; status?: ContentStatus; body?: object; approved?: boolean; scheduledFor?: Date } = {}) => {
  const { channel = "FACEBOOK_POST", status = "AWAITING_APPROVAL", body = words(), approved, scheduledFor } = o;
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Oak table", channel, status, scheduledFor } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body, createdBy: users.editor! } });
  if (approved) await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: v.id, verdict: "APPROVED", userId: users.approver!, packageHash: packageHash(item, v), scheduledFor } });
  return item.id;
};
const send = async (id: string, body: object, brandId = brand) => {
  const res = await act(new Request("http://x/", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), { params: Promise.resolve({ workspaceId: ws, brandId, contentId: id }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const rename = (id: string, title: string, from = "Oak table", brandId?: string) => send(id, { action: "rename", title, from }, brandId);
const name = async (id: string) => (await prisma.contentItem.findUniqueOrThrow({ where: { id } })).title;
const audits = (id: string) => prisma.auditEvent.findMany({ where: { entityId: id, action: "content.rename" } });

describe("rename", () => {
  it.each(["PLANNED", "AWAITING_APPROVAL", "APPROVED", "SCHEDULED", "PUBLISHED", "CANCELLED"] as const)("changes the name and nothing else of a post that is %s", async (status) => {
    const id = await post({ status, approved: true });
    const sent = async () => {
      const s = await releaseState({ workspaceId: ws, brandId: brand }, id, new Set(["brand.read"]), users.editor!);
      return { posted: s.posted, hash: s.latestPackageHash, approved: s.approvalValid, version: s.latestVersion };
    };
    const before = await sent();
    expect(await rename(id, "  Oak table,\n for\ttwelve ")).toEqual({ status: 200, body: { title: "Oak table, for twelve" } });
    expect(await name(id)).toBe("Oak table, for twelve");
    expect(await sent()).toEqual(before);
    expect(before.approved).toBe(true);
    expect(await prisma.contentItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status, workspaceId: ws, brandId: brand });
    expect(await prisma.agentRun.count({ where: { workspaceId: ws } })).toBe(0);
    expect(await audits(id)).toMatchObject([{ actorUserId: users.editor, workspaceId: ws, brandId: brand, entityType: "ContentItem", metadata: { from: "Oak table", to: "Oak table, for twelve" } }]);
  });

  it("someone else renamed it meanwhile: a 409, and theirs stays; the same name again is no change", async () => {
    const id = await post();
    await rename(id, "Elm table");
    expect(await rename(id, "Ash table")).toMatchObject({ status: 409, body: { code: "name.stale", name: "Elm table", detail: "The name was changed to “Elm table” meanwhile. Save again to replace it." } });
    expect(await rename(id, "Elm table")).toMatchObject({ status: 200, body: { title: "Elm table" } });
    expect(await name(id)).toBe("Elm table");
    expect(await audits(id)).toHaveLength(1);
  });

  it("needs a name of 200 characters at most", async () => {
    const id = await post();
    expect(await rename(id, " \n ")).toMatchObject({ status: 400, body: { detail: "Give the post a name." } });
    expect(await rename(id, "x".repeat(201))).toMatchObject({ status: 400, body: { detail: "The name takes 200 characters at most." } });
    expect(await rename(id, "x".repeat(200))).toMatchObject({ status: 200 });
  });

  it("keeps no character that breaks, hides or reorders the name, and every ordinary one", async () => {
    const clean = async (typed: string) => (await rename(await post(), typed)).body.title;
    expect(await clean("Oak\u0000 \u0007table\u202e")).toBe("Oak table");
    expect(await clean("Oak \ud83d")).toBe("Oak \ufffd");
    for (const hidden of ["\u200b\u200b", "\u200d", "\u0000", "\u202e"]) expect(await rename(await post(), hidden)).toMatchObject({ status: 400, body: { detail: "Give the post a name." } });
    for (const name of ["Été à l’atelier", "Famille 👨‍👩‍👧 ❤️", "שולחן אלון", "طاولة من خشب البلوط", "می‌خواهم"]) expect(await clean(name)).toBe(name);
  });

  it("an older name with such characters, or a longer one, is saved untouched and can be replaced", async () => {
    for (const title of ["Oak\u200b  table\u202e", "x".repeat(250)]) {
      const id = await post();
      await prisma.contentItem.update({ where: { id }, data: { title } });
      expect(await rename(id, title, title)).toEqual({ status: 200, body: { title } });
      expect(await audits(id)).toEqual([]);
      expect(await rename(id, "Elm", title)).toEqual({ status: 200, body: { title: "Elm" } });
    }
  });

  it("needs content.create, and the post in this business", async () => {
    const id = await post();
    expect((await rename(id, "Elm", undefined, other)).status).toBe(404);
    as("approver");
    expect((await rename(id, "Elm")).status).toBe(403);
    expect(await name(id)).toBe("Oak table");
  });
});

describe("a pin that goes out with its name as the title", () => {
  it.each(["AWAITING_APPROVAL", "APPROVED", "SCHEDULED", "PUBLISHED"] as const)("keeps its name when %s", async (status) => {
    const id = await post({ channel: "PINTEREST_PIN", status });
    expect(await rename(id, "Elm")).toMatchObject({ status: 409, body: { code: "name.public", detail: expect.stringMatching(/^This pin has no title of its own/) } });
    expect(await name(id)).toBe("Oak table");
    expect(await audits(id)).toEqual([]);
  });

  it("with a title of its own, or a hook that stands in for one, it is renamed like any post", async () => {
    for (const body of [{ pinTitle: "Oak" }, { hook: "Oak" }]) expect((await rename(await post({ channel: "PINTEREST_PIN", status: "SCHEDULED", body: words(body) }), "Elm")).status).toBe(200);
  });

  it("an older version without a title isn't approved again by itself: the name may have changed since", async () => {
    const scheduledFor = new Date(Date.now() + 86_400_000);
    const again = async (first: object) => {
      const id = await post({ channel: "PINTEREST_PIN", status: "APPROVED", body: words(first), approved: true, scheduledFor });
      await prisma.contentVersion.create({ data: { contentItemId: id, version: 2, body: words({ pinTitle: "Elm" }), createdBy: users.editor! } });
      expect((await rename(id, "Elm")).status).toBe(200);
      return (await send(id, { action: "makeMain", version: 2, from: 1 })).body.madeMain;
    };
    expect(await again({ pinTitle: "Oak" })).toMatchObject({ status: "APPROVED", approvalKept: true });
    expect(await again({})).toMatchObject({ status: "AWAITING_APPROVAL", approvalKept: false });
  });
});
