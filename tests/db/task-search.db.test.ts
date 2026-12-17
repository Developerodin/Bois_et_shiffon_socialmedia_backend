import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { brandAccess } from "@/server/auth/access";
import { taskViewer } from "@/server/tasks/access";
import { searchBrand } from "@/server/tasks/search";

/** Two brands with "Menu" rows of every kind; staff owns the workspace, the client holds a client-reviewer grant on b1. */
let ws: string;
let b1: string;
let b2: string;
let staff: string;
let client: string;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-task-search" } })).id;
  [b1, b2] = (
    await Promise.all([
      prisma.brand.create({ data: { workspaceId: ws, slug: "b1", displayName: "B1" } }),
      prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } }),
    ])
  ).map((b) => b.id) as [string, string];
  const [ownerRole, memberRole, clientRole] = await Promise.all([
    prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "Owner", isSystem: true, permissions: ["brand.read", "content.approve", "tasks.read", "tasks.manage"] } }),
    prisma.role.create({ data: { workspaceId: ws, slug: "member", name: "Member", isSystem: true, permissions: [] } }),
    prisma.role.create({ data: { workspaceId: ws, slug: "client-reviewer", name: "Client", isSystem: true, scope: "PROJECT", permissions: ["brand.read", "content.approve", "tasks.read", "content.approveAsClient"] } }),
  ]);
  staff = (await prisma.user.create({ data: { email: "staff@task-search.test" } })).id;
  client = (await prisma.user.create({ data: { email: "client@task-search.test" } })).id;
  await prisma.workspaceMember.createMany({ data: [{ workspaceId: ws, userId: staff, roleId: ownerRole.id }, { workspaceId: ws, userId: client, roleId: memberRole.id }] });
  await prisma.brandMember.create({ data: { workspaceId: ws, brandId: b1, userId: client, roleId: clientRole.id } });

  for (const brandId of [b1, b2]) {
    const tag = brandId === b1 ? "one" : "two";
    const [shared, internal] = await Promise.all([
      prisma.workProject.create({ data: { workspaceId: ws, brandId, name: `Menu shared ${tag}`, clientVisible: true } }),
      prisma.workProject.create({ data: { workspaceId: ws, brandId, name: `Menu internal ${tag}` } }),
    ]);
    await prisma.task.createMany({
      data: [
        { workspaceId: ws, brandId, title: `Menu reviewed ${tag}`, reviewerId: client },
        { workspaceId: ws, brandId, title: `Menu in shared ${tag}`, workProjectId: shared.id },
        { workspaceId: ws, brandId, title: `Menu internal ${tag}`, workProjectId: internal.id },
        { workspaceId: ws, brandId, title: `Menu plain ${tag}` },
      ],
    });
    await Promise.all([
      prisma.contentItem.create({ data: { workspaceId: ws, brandId, title: `Menu post ${tag}`, channel: "INSTAGRAM_POST" } }),
      prisma.product.create({ data: { workspaceId: ws, brandId, source: "MANUAL", title: `Menu board ${tag}` } }),
      prisma.campaign.create({ data: { workspaceId: ws, brandId, name: `Menu sale ${tag}`, startsAt: new Date("2026-11-01T00:00:00Z") } }),
    ]);
  }
});

async function search(userId: string, brandId: string, q = "menu") {
  const access = await brandAccess(ws, brandId, userId);
  const scope = { userId, workspaceId: ws, brandId, perms: access.perms, clientReviewer: access.clientReviewer };
  return searchBrand(scope, taskViewer(scope), q);
}
const titles = (hits: { title: string }[]) => hits.map((h) => h.title).sort();

describe("search", () => {
  it("search hides internal tasks from clients", async () => {
    const out = await search(client, b1);
    expect(titles(out.tasks)).toEqual(["Menu in shared one", "Menu reviewed one"]);
    expect(titles(out.projects)).toEqual(["Menu shared one"]);
    expect(titles(out.posts)).toEqual(["Menu post one"]);
    // Products and campaigns follow their lists (brand.read), which client reviewers read today.
    expect(titles(out.products)).toEqual(["Menu board one"]);
    expect(titles(out.campaigns)).toEqual(["Menu sale one"]);
  });

  it("search never returns another brand's rows", async () => {
    const out = await search(staff, b1);
    const all = [...out.tasks, ...out.projects, ...out.posts, ...out.products, ...out.campaigns];
    expect(all.length).toBe(4 + 2 + 1 + 1 + 1);
    expect(all.every((h) => h.title.endsWith(" one"))).toBe(true);
  });

  it("a typed % is a character, not a wildcard", async () => {
    const out = await search(staff, b1, "m%u");
    expect([...out.tasks, ...out.projects, ...out.posts, ...out.products, ...out.campaigns]).toEqual([]);
  });

  it("finds a post by its idea's name and says which idea, never by another brand's idea or for a cancelled post", async () => {
    const idea = (brandId: string, title: string, status: "PLANNED" | "DISMISSED" = "PLANNED") =>
      prisma.opportunity.create({ data: { workspaceId: ws, brandId, dedupeKey: `${brandId}-${title}`, title, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 1, status } });
    const post = (title: string, opportunityId: string, over: object = {}) =>
      prisma.contentItem.create({ data: { workspaceId: ws, brandId: b1, title, channel: "INSTAGRAM_POST", opportunityId, ...over } });
    const own = await idea(b1, "Caring for 100% oiled teak");
    const foreign = await idea(b2, "Oiled teak of the other brand");
    const dismissed = await idea(b1, "Oiled teak nobody wanted", "DISMISSED");
    await idea(b1, "Oiled teak without a post");
    await post("Wait, wipe", own.id);
    await post("Oiled teak, part two", own.id);
    await post("Gone", own.id, { status: "CANCELLED" });
    await post("Wrongly linked", foreign.id);

    const hits = async (who: string, q: string) => (await search(who, b1, q)).posts.map((p) => [p.title, p.idea ?? null]).sort();
    const both = [["Oiled teak, part two", "Caring for 100% oiled teak"], ["Wait, wipe", "Caring for 100% oiled teak"]];
    expect(await hits(staff, "oiled teak")).toEqual(both);
    // The posts list names each post's idea to everyone with brand.read, so a client finds the same.
    expect(await hits(client, "oiled teak")).toEqual(both);
    expect(await hits(staff, "100% oiled")).toEqual(both);
    expect(await hits(staff, "nobody wanted")).toEqual([]);
    expect(await hits(staff, "part two")).toEqual([["Oiled teak, part two", null]]);
    // A dismissed idea that still has a post: named as Track names it, with nothing about the dismissal.
    await post("Kept reel", dismissed.id);
    expect((await search(client, b1, "nobody wanted")).posts).toEqual([{ kind: "post", id: expect.any(String), title: "Kept reel", idea: "Oiled teak nobody wanted" }]);
  });
});
