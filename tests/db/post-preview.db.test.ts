import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`) }));

import { prisma } from "@/server/db/prisma";
import { GET as view } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as preview, POST as unsaved } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/preview/route";
import { packageHash } from "@/server/services/publishing";

/**
 * The Post Preview's read through the real route: one version at a time, never another's media; an approved v2 under
 * an unapproved v3 says v2 no longer publishes; foreign keys come back unsigned. No network: fetch fails loudly.
 */
let ws: string;
let brand: string;
const users: Record<string, string> = {};

beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-post-preview" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, websiteUrl: "https://oak.example" } });
  for (const [slug, permissions] of Object.entries({ viewer: ["brand.read"], approver: ["brand.read", "content.approve", "publish.execute"] })) {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } });
    const u = await prisma.user.create({ data: { email: `${slug}@post-preview.test`, name: slug } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
    users[slug] = u.id;
  }
  await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "ig1", displayName: "@oakandco", status: "ACTIVE", scopes: [], connectedByUserId: users.approver!, encryptedCredentials: "x", credentialKeyVersion: 1 },
  });
});

const own = (n: string) => `${ws}/${brand}/${n}.jpg`;
async function carousel() {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Oak table", channel: "INSTAGRAM_CAROUSEL", status: "AWAITING_APPROVAL" } });
  const body = (keys: string[], caption: string) => ({ hook: "Hook note", caption, hashtags: ["#oak"], slides: ["Slide note"], script: [], pinTitle: "", altText: "Alt", photoKeys: keys });
  const v1 = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: body([own("a"), own("b")], "First"), createdBy: "agent" } });
  const v2 = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 2, body: body([own("c"), own("d")], "Second"), createdBy: "agent" } });
  await prisma.approvalDecision.create({ data: { contentItemId: item.id, contentVersionId: v2.id, workspaceId: ws, brandId: brand, verdict: "APPROVED", userId: users.approver!, packageHash: packageHash(item, v2) } });
  await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 3, body: body([own("e"), "other-ws/other-brand/x.jpg"], "Third"), createdBy: users.approver! } });
  void v1;
  return item.id;
}

const get = (id: string, v?: string) =>
  preview(new Request(`http://x/api?${v === undefined ? "" : `v=${v}`}`, { headers: { "X-Workspace-Id": ws } }), { params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) });

describe("Post Preview read", () => {
  it("defaults to the latest version, unapproved; an approved v2 under it is approved earlier, not what publishes", async () => {
    who.userId = users.approver!;
    const id = await carousel();
    const res = await get(id);
    expect(res.status).toBe(200);
    const p = await res.json();
    expect(p.version).toMatchObject({ version: 3, state: "none", latest: true });
    expect(p.versions.map((v: { version: number; state: string }) => [v.version, v.state])).toEqual([[3, "none"], [2, "approvedEarlier"], [1, "none"]]);
    // Its own pictures in order; a key of another brand comes back unsigned, never replaced.
    expect(p.version.pictures).toEqual([{ key: own("e"), url: `https://signed.example/${own("e")}` }, { key: "other-ws/other-brand/x.jpg", url: null }]);
    expect(p.version.fields).toMatchObject({ platform: "instagram", format: "carousel", caption: "Third\n\n#oak", altText: "Alt" });
    expect(JSON.stringify(p.version.fields)).not.toMatch(/Hook note|Slide note/);
    expect(p.accounts).toEqual([expect.objectContaining({ displayName: "@oakandco" })]);
  });

  it("v=2 shows v2's own media and text only", async () => {
    who.userId = users.approver!;
    const id = await carousel();
    const p = await (await get(id, "2")).json();
    expect(p.version).toMatchObject({ version: 2, state: "approvedEarlier", latest: false });
    expect(p.version.pictures.map((x: { key: string }) => x.key)).toEqual([own("c"), own("d")]);
    expect(p.version.text).toBe("Second\n\n#oak");
  });

  it("the approval on the latest version is the one that publishes", async () => {
    who.userId = users.approver!;
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Pin", channel: "PINTEREST_PIN", status: "APPROVED" } });
    const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: { hook: "", caption: "Desc", hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [own("p")] }, createdBy: "agent" } });
    await prisma.approvalDecision.create({ data: { contentItemId: item.id, contentVersionId: v.id, workspaceId: ws, brandId: brand, verdict: "APPROVED", userId: users.approver!, packageHash: packageHash(item, v) } });
    const p = await (await get(item.id)).json();
    expect(p.version).toMatchObject({ state: "approvedCurrent" });
    // The title falls back to the post's, the link to the brand's website, as the publisher sends them.
    expect(p.version.fields).toMatchObject({ platform: "pinterest", title: "Pin", description: "Desc", link: "https://oak.example/" });
  });

  it("an unknown version is a 404; a viewer gets no account names", async () => {
    who.userId = users.viewer!;
    const id = await carousel();
    expect((await get(id, "9")).status).toBe(404);
    expect((await get(id, "x")).status).toBe(400);
    expect((await get(id, "0")).status).toBe(400);
    expect((await (await get(id)).json()).accounts).toEqual([]);
  });

  it("a version approved and then sent back is not 'approved earlier'", async () => {
    who.userId = users.approver!;
    const id = await carousel();
    const v2 = (await prisma.contentVersion.findFirst({ where: { contentItemId: id, version: 2 } }))!;
    await new Promise((r) => setTimeout(r, 5));
    await prisma.approvalDecision.create({ data: { contentItemId: id, contentVersionId: v2.id, workspaceId: ws, brandId: brand, verdict: "CHANGES_REQUESTED", userId: users.approver!, packageHash: "x" } });
    const p = await (await get(id, "2")).json();
    expect(p.version.state).toBe("none");
  });

  it("no raw body leaves the route: creative notes stay out; versions are {version, state, from}; accounts {id, displayName, provider}", async () => {
    who.userId = users.approver!;
    const id = await carousel();
    const p = await (await get(id)).json();
    expect(JSON.stringify(p)).not.toMatch(/Hook note|Slide note/);
    expect(Object.keys(p.versions[0]).sort()).toEqual(["from", "state", "version"]);
    expect(Object.keys(p.accounts[0]).sort()).toEqual(["displayName", "id", "provider"]);
  });

  it("another brand's post is a 404", async () => {
    who.userId = users.approver!;
    const other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "other", displayName: "Other" } })).id;
    const foreign = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: other, title: "Not ours", channel: "FACEBOOK_POST", status: "AWAITING_APPROVAL" } });
    expect((await get(foreign.id)).status).toBe(404);
  });

  it("an unsaved draft: own keys signed, others null; no versions, no approval; readiness as if waiting for approval", async () => {
    who.userId = users.approver!;
    const role = await prisma.role.create({ data: { workspaceId: ws, slug: "editor", name: "editor", permissions: ["brand.read", "content.create"] } });
    const u = await prisma.user.create({ data: { email: "editor@post-preview.test", name: "editor" } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
    who.userId = u.id;
    const id = await carousel();
    const post = (body: unknown) => unsaved(new Request("http://x/api", { method: "POST", headers: { "X-Workspace-Id": ws, "content-type": "application/json" }, body: JSON.stringify({ body }) }), { params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) });
    const res = await post({ caption: "Local edit", hashtags: ["#new"], slides: ["NOTE"], photoKeys: [own("z"), "https://evil.example/x.jpg"] });
    expect(res.status).toBe(200);
    const p = await res.json();
    expect(p.versions).toEqual([]);
    expect(p.unsaved.fields).toMatchObject({ caption: `Local edit${"\n\n"}#new` });
    expect(p.unsaved.pictures).toEqual([{ key: own("z"), url: `https://signed.example/${own("z")}` }, { key: "https://evil.example/x.jpg", url: null }]);
    expect(p.unsaved.readiness.blockers.map((b: { code: string }) => b.code)).toContain("approval");
    expect(JSON.stringify(p)).not.toMatch(/NOTE/);
    // Past what a draft stores: in words a person can act on, as saving says it.
    const long = await post({ caption: "a".repeat(5001) });
    expect([long.status, (await long.json()).title]).toEqual([400, "The text takes 5000 characters at most."]);
    expect((await (await post({ hashtags: "x" })).json()).title).toBe("Something in this draft can't be previewed.");
    // One hashtag over what Instagram takes, said while still editing.
    const over = await (await post({ caption: "Local edit", hashtags: ["#a", "#b", "#c", "#d", "#e", "#f"] })).json();
    expect(over.unsaved.readiness.blockers).toContainEqual(expect.objectContaining({ code: "hashtagsOver" }));
    // A viewer can't preview an unsaved draft.
    who.userId = users.viewer!;
    expect((await post({ caption: "x" })).status).toBe(403);
  });

  it("a scheduled attempt says which version it carries, in the preview and in the post view", async () => {
    who.userId = users.approver!;
    const id = await carousel();
    const v2 = (await prisma.contentVersion.findFirst({ where: { contentItemId: id, version: 2 } }))!;
    const conn = (await prisma.integrationConnection.findFirst({ where: { brandId: brand, provider: "INSTAGRAM" } }))!;
    const runAt = new Date(Date.now() + 86_400_000);
    await prisma.publicationAttempt.create({ data: { workspaceId: ws, brandId: brand, contentItemId: id, contentVersionId: v2.id, packageHash: "h", connectionId: conn.id, provider: "INSTAGRAM", target: {}, status: "SCHEDULED", runAt, createdByUserId: users.approver! } });
    const p = await (await get(id)).json();
    expect(p.attempts).toEqual([{ status: "SCHEDULED", at: runAt.toISOString(), version: 2 }]);
    const r = await (await view(new Request("http://x/api", { headers: { "X-Workspace-Id": ws } }), { params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) })).json();
    expect(r.attempts[0]).toMatchObject({ status: "SCHEDULED", contentVersionId: v2.id, version: 2 });
  });

  it("an older version shows the post's date in the brand's zone, not UTC", async () => {
    who.userId = users.approver!;
    const id = await carousel();
    await prisma.brandProfile.updateMany({ where: { brandId: brand }, data: { timeZone: "Europe/Paris" } });
    try {
      expect((await (await get(id, "2")).json()).version.timeZone).toBe("Europe/Paris");
    } finally {
      await prisma.brandProfile.updateMany({ where: { brandId: brand }, data: { timeZone: null } });
    }
  });

  it("a latest version whose approval no longer matches what it sends is 'none', not 'approved earlier'", async () => {
    who.userId = users.approver!;
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Stale", channel: "INSTAGRAM_POST", status: "AWAITING_APPROVAL" } });
    const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: { caption: "Hi", photoKeys: [own("s")] }, createdBy: "agent" } });
    await prisma.approvalDecision.create({ data: { contentItemId: item.id, contentVersionId: v.id, workspaceId: ws, brandId: brand, verdict: "APPROVED", userId: users.approver!, packageHash: "stale" } });
    const p = await (await get(item.id)).json();
    expect(p.version.state).toBe("none");
    expect(p.versions).toEqual([{ version: 1, state: "none", from: null }]);
  });

  it("the post's account and board go only to people who publish or approve", async () => {
    const conn = (await prisma.integrationConnection.findFirst({ where: { brandId: brand, provider: "INSTAGRAM" } }))!;
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Booked", channel: "INSTAGRAM_POST", status: "AWAITING_APPROVAL", connectionId: conn.id, plannedBoardName: "Tables" } });
    who.userId = users.approver!;
    expect((await (await get(item.id)).json()).item).toMatchObject({ connectionId: conn.id, plannedBoardName: "Tables" });
    who.userId = users.viewer!;
    expect((await (await get(item.id)).json()).item).toMatchObject({ connectionId: null, plannedBoardName: null });
  });

  it("an unsaved draft keeps the saved fields the editor doesn't edit (the AI line)", async () => {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug: "editor2", name: "editor2", permissions: ["brand.read", "content.create"] } });
    const u = await prisma.user.create({ data: { email: "editor2@post-preview.test", name: "editor2" } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
    who.userId = u.id;
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "AI", channel: "INSTAGRAM_POST", status: "AWAITING_APPROVAL" } });
    await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: { caption: "Old", aiDisclosure: true, language: "fr", photoKeys: [own("ai")] }, createdBy: "agent" } });
    const res = await unsaved(new Request("http://x/api", { method: "POST", headers: { "X-Workspace-Id": ws, "content-type": "application/json" }, body: JSON.stringify({ body: { caption: "New" } }) }), { params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: item.id }) });
    const p = await res.json();
    expect(p.unsaved.text).toBe(["New", "Créé avec l'IA."].join("\n\n"));
    expect(p.unsaved.pictures.map((x: { key: string }) => x.key)).toEqual([own("ai")]);
  });

  it("an unsaved YouTube draft shows its edited title over the saved settings; the Short flag stays the video's", async () => {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "YT", channel: "YOUTUBE_VIDEO", status: "AWAITING_APPROVAL" } });
    const settings = { title: "Saved title", privacy: "public", madeForKids: false, short: true, tags: ["oak"] };
    await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: { caption: "Saved", videoKey: `${ws}/${brand}/clip.mp4`, youtube: settings }, createdBy: "agent" } });
    const post = async (body: object) => {
      const res = await unsaved(new Request("http://x/api", { method: "POST", headers: { "X-Workspace-Id": ws, "content-type": "application/json" }, body: JSON.stringify({ body }) }), { params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: item.id }) });
      expect(res.status).toBe(200);
      return (await res.json()).unsaved.fields;
    };
    // short: false is not the editor's to change: the video decides it, as saving keeps it.
    expect(await post({ caption: "New", youtube: { title: "  Edited title ", short: false } })).toMatchObject({ platform: "youtube", title: "Edited title", short: true, description: "New\n\n#Shorts" });
    expect(await post({ caption: "New" })).toMatchObject({ title: "Saved title", short: true });
  });

  it("an unsaved YouTube title over YouTube's limit is a blocker, as saving it would be refused", async () => {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "YT", channel: "YOUTUBE_VIDEO", status: "AWAITING_APPROVAL" } });
    const settings = { title: "Saved title", privacy: "public", madeForKids: false, short: true, tags: ["oak"] };
    await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: { caption: "Saved", videoKey: `${ws}/${brand}/clip.mp4`, youtube: settings }, createdBy: "agent" } });
    const blockers = async (title: string) => {
      const res = await unsaved(new Request("http://x/api", { method: "POST", headers: { "X-Workspace-Id": ws, "content-type": "application/json" }, body: JSON.stringify({ body: { caption: "New", youtube: { title } } }) }), { params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: item.id }) });
      return ((await res.json()).unsaved.readiness.blockers as { code: string }[]).map((b) => b.code);
    };
    expect(await blockers("x".repeat(150))).toContain("youtube");
    expect(await blockers("Fine")).not.toContain("youtube");
  });
});
