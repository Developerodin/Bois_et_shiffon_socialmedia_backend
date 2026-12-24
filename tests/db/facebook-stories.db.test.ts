import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", async (orig) => ({ ...(await orig<object>()), kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/services/x-allowed", async (orig) => {
  const real = await orig<typeof import("@/server/services/x-allowed")>();
  return { ...real, channelsOff: vi.fn(real.channelsOff) };
});
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`), mediaExists: vi.fn(async () => true), getMediaBytes: vi.fn(async () => { throw new Error("no source is read"); }), putMedia: vi.fn(async () => {}) }));

import type { ContentChannel, Prisma } from "@prisma/client";
import { GET as list } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { GET as view, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { qualityAgent } from "@/server/agents/definitions/quality";
import { startAgentRun } from "@/server/agents/engine";
import { approvedExamples } from "@/server/content/examples";
import { settlePersonDrafts } from "@/server/content/person-drafts";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { autoPublish } from "@/server/services/automations";
import { packageHash } from "@/server/services/publishing";
import { channelsOff, wontGoOut } from "@/server/services/x-allowed";
import { createStoryVersion, deleteStory, duplicateStory } from "@/server/stories/service";

/** Facebook stories, release 2: a copy of an Instagram story, handled as a story everywhere. Nothing is sent anywhere. */
const PERMS = ["brand.read", "content.read", "content.create", "content.approve", "publish.execute", "content.download", "rules.approve"];
const IG = "INSTAGRAM_STORY", FB = "FACEBOOK_STORY";
let ws: string;
let brand: string;
let owner: string;
let second: string;
let ownerRole: string;
const pages: Record<string, string> = {};
const scope = () => ({ workspaceId: ws, brandId: brand });
const me = () => ({ ...scope(), userId: owner });
const params = (more: object = {}) => ({ params: Promise.resolve({ ...scope(), ...more }) as never });
const outside = vi.fn(async (): Promise<Response> => { throw new Error("no network in tests"); });
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a route's answer, read field by field
type Json = any;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-fb-stories" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  await prisma.brandProfile.create({ data: { ...scope(), timeZone: "UTC" } });
  ownerRole = (await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: PERMS } })).id;
  owner = (await prisma.user.create({ data: { email: "owner@fb-stories.test", name: "owner" } })).id;
  second = (await prisma.user.create({ data: { email: "second@fb-stories.test", name: "second" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner, roleId: ownerRole } });
  for (const provider of ["META", "INSTAGRAM"] as const) {
    pages[provider] = (await prisma.integrationConnection.create({
      data: { ...scope(), provider, externalAccountId: `acct-${provider}`, displayName: "Oak Page", status: "ACTIVE", scopes: [], connectedByUserId: owner, encryptedCredentials: encryptCredentials({ accessToken: "a" }, 1), credentialKeyVersion: 1 },
    })).id;
  }
});
beforeEach(async () => {
  who.userId = owner;
  outside.mockClear();
  vi.mocked(startAgentRun).mockClear();
  vi.stubGlobal("fetch", outside);
  for (const m of ["warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await prisma.contentItem.deleteMany({ where: { workspaceId: ws } });
  // A second approver only where a test adds one: with one, nobody may approve their own draft.
  await prisma.workspaceMember.deleteMany({ where: { userId: second } });
});
afterEach(() => {
  expect(outside).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(channelsOff).mockReset(); // back to the real one
});

const file = { width: 1080, height: 1920, bytes: 1000 };
const key = (name: string) => `${ws}/${brand}/stories/${name}`;
/** A finished frame; `clip`: its length in seconds. */
const frame = (i: number, clip?: number, more: object = {}) => ({
  label: "Nouveau", headline: `Table ${i}`, body: "", source: { kind: "library", id: `p${i}` }, mediaKey: `${ws}/${brand}/p${i}.jpg`, rights: { kind: "owned" }, aiMark: false,
  ...(clip === undefined ? { mediaKind: "photo", renderedKey: key(`f${i}.jpg`), file } : { mediaKind: "video", renderedKey: key(`f${i}.mp4`), file: { ...file, durationSec: clip } }),
  ...more,
});
const body = (frames: object[] = [frame(0), frame(1), frame(2)], more: object = {}) => ({ frames, cta: "Voir la table", link: "https://oak.example/table", hook: "Table 0", productIds: [] as string[], brandMark: false, ...more });
async function story(channel: ContentChannel, status: Prisma.ContentItemUncheckedCreateInput["status"], draft: object | null = body(), over: Partial<Prisma.ContentItemUncheckedCreateInput> = {}) {
  const item = await prisma.contentItem.create({ data: { ...scope(), title: "Oak table", channel, status, brief: { goal: "sales" }, ...over } });
  if (draft) await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: owner, body: draft as Prisma.InputJsonValue } });
  return item.id;
}
const newest = (contentItemId: string) => prisma.contentVersion.findFirstOrThrow({ where: { contentItemId }, orderBy: { version: "desc" } });
const checked = async (id: string, overall: "PASS" | "BLOCKER" = "PASS", results: object[] = []) => void (await prisma.qualityCheck.create({ data: { contentVersionId: (await newest(id)).id, overall, results: results as Prisma.InputJsonValue } }));
const decided = async (id: string, channel: ContentChannel, verdict: "APPROVED" | "CHANGES_REQUESTED", note?: string) => {
  const v = await newest(id);
  await prisma.approvalDecision.create({ data: { ...scope(), contentItemId: id, contentVersionId: v.id, verdict, note, userId: owner, packageHash: packageHash({ id, channel }, v) } });
};
/** A story approved on its latest draft. */
async function approved(channel: ContentChannel, draft: object = body(), over: object = {}) {
  const id = await story(channel, "APPROVED", draft, over);
  await checked(id);
  await decided(id, channel, "APPROVED");
  return id;
}
const send = async (id: string, b: object, brandId = brand): Promise<{ status: number; body: Json }> => {
  const res = await act(new Request("http://x/", { method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json" } }), params({ contentId: id, brandId }));
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};
const see = async (id: string): Promise<Json> => (await view(new Request("http://x/"), params({ contentId: id }))).json();
const items = async (): Promise<Json> => (await list(new Request("http://x/api"), params())).json();
const approve = (id: string, version: number, seen: Date | null = null) => send(id, { action: "decide", version, verdict: "APPROVED", seenScheduledFor: seen?.toISOString() ?? null, noAutoPublish: true });
const row = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id }, include: { versions: { orderBy: { version: "desc" } } } });
const attempts = (contentItemId: string) => prisma.publicationAttempt.findMany({ where: { contentItemId }, orderBy: { createdAt: "asc" } });
/** As if every channel were on, whatever turns it on. */
const letThrough = () => void vi.mocked(channelsOff).mockResolvedValue(() => false);
type Call = { schemaName: string; system: string; prompt: string; mock: unknown };
const asked: Call[] = [];
const ctx = () => ({ runId: "test-run", brand: { ...scope(), displayName: "Oak & Co", websiteUrl: "https://oak.example" }, log: vi.fn(async () => {}), ai: { generateObject: async (c: Call) => (asked.push(c), c.mock) } }) as never;

describe("a Facebook story is a story everywhere", () => {
  it("needs its check, then is approved without a caption", async () => {
    const id = await story(FB, "AWAITING_APPROVAL");
    expect((await see(id)).checkOptional).toBe(false);
    expect((await approve(id, 1)).body.detail).toContain("quality check must pass");
    await checked(id);
    expect((await approve(id, 1)).status).toBe(200);
    expect((await row(id)).status).toBe("APPROVED");
  });

  it("a blocker can't be approved anyway, as on an Instagram story", async () => {
    for (const channel of [IG, FB] as const) {
      const id = await story(channel, "DRAFT_REVIEW");
      await checked(id, "BLOCKER", [{ check: "Frame files", status: "blocker", note: "x" }]);
      expect((await see(id)).approvalBlockers).toBeNull();
      expect((await send(id, { action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: null, override: true, note: "Fine as it is" })).status).toBe(409);
    }
  });

  it("the daily job leaves a person's story in review", async () => {
    const id = await story(FB, "DRAFT_REVIEW");
    const post = await story("FACEBOOK_POST", "DRAFT_REVIEW", { caption: "Oak" });
    expect(await settlePersonDrafts()).toBe(1);
    expect([(await row(id)).status, (await row(post)).status]).toEqual(["DRAFT_REVIEW", "AWAITING_APPROVAL"]);
  });

  it("isn't auto-published, saved as a text draft, or given a main version", async () => {
    letThrough();
    const id = await approved(FB);
    await autoPublish(me(), id);
    expect(await attempts(id)).toEqual([]);
    expect(await send(id, { action: "edit", version: 1, body: { caption: "Oak" } })).toMatchObject({ status: 400, body: { code: "story.useEditStory" } });
    expect(await send(id, { action: "makeMain", version: 1, from: 1 })).toMatchObject({ status: 400, body: { code: "main.notHere" } });
    expect((await see(id)).canMakeMain).toBe(false);
  });

  it("is booked with its frames", async () => {
    letThrough();
    const id = await approved(FB);
    expect((await send(id, { action: "publish", version: 1, connectionId: pages.META, runAt: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(200);
    expect((await attempts(id))[0]).toMatchObject({ provider: "META", status: "SCHEDULED", target: { story: true, frames: 3, progress: [] } });
  });

  it("has its tab and first frame in the list, and no captions as examples", async () => {
    const id = await approved(FB, body(undefined, { caption: "not a caption" }));
    expect((await items()).items.find((i: Json) => i.id === id)).toMatchObject({ tab: "drafts", rendering: false, firstFrameUrl: `https://signed.example/${key("f0.jpg")}` });
    expect(await approvedExamples(scope(), FB)).toEqual([]);
  });

  it("blocked only for its media, no rewrite is started or offered", async () => {
    const id = await story(FB, "DRAFT_REVIEW");
    await checked(id, "BLOCKER", [{ check: "Frame files", status: "blocker", note: "x" }]);
    expect(await send(id, { action: "rewrite", version: 1 })).toMatchObject({ status: 409, body: { detail: expect.stringContaining("needs a person") } });
    await expect(creatorAgent.run(ctx(), {})).rejects.toThrow(/Nothing to write/);
    expect((await items()).items[0].needsAttention).toBe(false);
  });

  it("sent back, it is written by the story writer for Facebook", async () => {
    const id = await story(FB, "DRAFT_REVIEW");
    await decided(id, FB, "CHANGES_REQUESTED", "Shorter");
    asked.length = 0;
    await creatorAgent.run(ctx(), { itemId: id }); // its pictures aren't in this library, so nothing is saved
    expect(asked).toHaveLength(1);
    expect(asked[0]!.schemaName).toBe("story_rewrite");
    expect(asked[0]!.prompt).toContain("Channel: FACEBOOK_STORY");
    expect(asked[0]!.system).toContain("Facebook story");
    expect(asked[0]!.system).not.toMatch(/instagram|\btap|link in bio|lien en bio|button/i);
    expect((await row(id)).versions).toHaveLength(1);
  });

  it("its rewritten frames are saved as its next version, and it can be deleted", async () => {
    const id = await story(FB, "DRAFT_REVIEW");
    await prisma.$transaction((tx) => createStoryVersion(tx, scope(), id, 1, body([frame(3), frame(4), frame(5)]) as never, { kind: "agent", runId: "r" }));
    expect((await row(id)).versions.map((v) => v.version)).toEqual([2, 1]);
    await deleteStory(me(), id);
    expect(await prisma.contentItem.count({ where: { id } })).toBe(0);
  });

  it("the check is told a Page has no link in bio", async () => {
    const id = await story(FB, "DRAFT_REVIEW", body(undefined, { cta: "Lien en bio" }));
    asked.length = 0;
    await qualityAgent.run(ctx(), { itemId: id });
    expect(asked[0]!.prompt).toMatch(/Page has no link in bio.*lien en bio.*warning/i);
    expect(asked[0]!.prompt).not.toContain("suggest 'Link in bio'");
    expect((await row(id)).status).toBe("AWAITING_APPROVAL");
  });

  it("can't be duplicated: not found, and nothing is made; an Instagram story can", async () => {
    const id = await story(FB, "AWAITING_APPROVAL");
    expect(await send(id, { action: "duplicate" })).toMatchObject({ status: 404, body: { code: "story.notFound" } });
    await expect(duplicateStory(me(), id)).rejects.toMatchObject({ code: "story.notFound" });
    expect(await prisma.contentItem.count({ where: { workspaceId: ws } })).toBe(1);
    const ig = await story(IG, "AWAITING_APPROVAL");
    const copy = await send(ig, { action: "duplicate" });
    expect(copy.status).toBe(201);
    expect(await row(copy.body.id)).toMatchObject({ channel: IG, status: "PLANNED" });
  });
});

/** Turns stories on as the server's setting does: for one workspace, or everyone. */
const on = (setting = ws) => void vi.stubEnv("FACEBOOK_STORIES_ENABLED", setting);

describe("the switch, FACEBOOK_STORIES_ENABLED", () => {
  const off = async (workspaceId: string, channel: ContentChannel = FB) => (await channelsOff(workspaceId))("META", channel);
  it("empty: off for everyone; a list: on for those only; true: on for everyone; posts don't follow it", async () => {
    for (const [setting, mine, theirs] of [["", true, true], [ws, false, true], [`x, ${ws} ,y`, false, true], ["true", false, false], [ws.slice(1), true, true]] as const) {
      on(setting);
      expect([await off(ws), await off("another")], JSON.stringify(setting)).toEqual([mine, theirs]);
      expect(await off(ws, "FACEBOOK_POST")).toBe(false);
    }
    on("another");
    expect(wontGoOut("META", FB)).toContain("Facebook stories is switched off for this workspace");
    on("");
    expect(wontGoOut("META", FB)).toContain("Facebook stories is switched off on this server");
  });

  it("Reels and stories each follow their own", async () => {
    for (const [reels, stories] of [["true", ""], ["", "true"]] as const) {
      vi.stubEnv("FACEBOOK_REELS_ENABLED", reels);
      on(stories);
      expect([await off(ws, "FACEBOOK_REEL"), await off(ws)]).toEqual([!reels, !stories]);
    }
  });

  it("a post's own answer says it is on, and nothing when it isn't; the posts list never does", async () => {
    const id = await story(IG, "AWAITING_APPROVAL");
    for (const setting of ["", "another"]) {
      on(setting);
      expect(await see(id)).not.toHaveProperty("facebookStories");
    }
    for (const setting of [ws, "true"]) {
      on(setting);
      expect((await see(id)).facebookStories).toBe(true);
      expect(await items()).not.toHaveProperty("facebookStories");
    }
  });
});
