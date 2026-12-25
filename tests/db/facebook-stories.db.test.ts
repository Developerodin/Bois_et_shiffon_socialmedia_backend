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
vi.mock("@/server/services/connections", async (orig) => {
  const real = await orig<typeof import("@/server/services/connections")>();
  return { ...real, accessToken: vi.fn(real.accessToken) };
});
vi.mock("@/server/catalog/linked", async (orig) => {
  const real = await orig<typeof import("@/server/catalog/linked")>();
  return { ...real, linkedProducts: vi.fn(real.linkedProducts) };
});
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`), mediaExists: vi.fn(async () => true), getMediaBytes: vi.fn(async () => { throw new Error("no source is read"); }), putMedia: vi.fn(async () => {}) }));

import type { ContentChannel, Prisma } from "@prisma/client";
import { unzipSync } from "fflate";
import { GET as list } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { GET as summary } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/summary/route";
import { GET as view, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as pack } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/stories/[contentId]/package/route";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { qualityAgent } from "@/server/agents/definitions/quality";
import { startAgentRun } from "@/server/agents/engine";
import { approvedExamples } from "@/server/content/examples";
import { linkedProducts } from "@/server/catalog/linked";
import { settlePersonDrafts } from "@/server/content/person-drafts";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { autoPublish } from "@/server/services/automations";
import { executePublication, packageHash, postRest } from "@/server/services/publishing";
import { previewState } from "@/server/services/post-preview";
import { setPostDate } from "@/server/services/post-date";
import { PUBLISHERS } from "@/server/integrations/publishers";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { parseTrackQuery, trackIdeas, type TrackQuery } from "@/server/content/idea-track";
import { channelsOff, wontGoOut } from "@/server/services/x-allowed";
import { getMediaBytes, mediaExists, putMedia } from "@/server/storage/media";
import { checkStory } from "@/server/stories/checks";
import { createStoryVersion, deleteStory, duplicateStory } from "@/server/stories/service";

/** Facebook stories, release 2: a copy of an Instagram story, handled as a story everywhere. Nothing is sent anywhere. */
const PERMS = ["brand.read", "content.read", "content.create", "content.approve", "publish.execute", "content.download", "rules.approve"];
const IG = "INSTAGRAM_STORY", FB = "FACEBOOK_STORY";
let ws: string;
let brand: string;
let brand2: string;
let owner: string;
let second: string;
let ownerRole: string;
let readerRole: string;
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
  brand2 = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  await prisma.brandProfile.create({ data: { ...scope(), timeZone: "UTC" } });
  ownerRole = (await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: PERMS } })).id;
  readerRole = (await prisma.role.create({ data: { workspaceId: ws, slug: "reader", name: "reader", permissions: ["brand.read", "content.read"] } })).id;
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
  vi.mocked(mediaExists).mockReset().mockResolvedValue(true);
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
const NOT_YET = "Links to Facebook stories can't be saved yet. Leave the link empty.";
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

const copy = (id: string, version = 1, brandId = brand) => send(id, { action: "copyToFacebook", version }, brandId);
const facebookStories = () => prisma.contentItem.count({ where: { workspaceId: ws, channel: FB } });

describe("the copy of an Instagram story", () => {
  beforeEach(() => on());

  it("is a story of its own with the same finished files, and waits for its own check and approval", async () => {
    const when = new Date(Date.now() + 3 * 86_400_000);
    const campaign = await prisma.campaign.create({ data: { ...scope(), name: "Sale", startsAt: new Date() } });
    const same = body([frame(0), frame(1, 6), frame(2)], { productIds: ["p-1"] });
    const draft = { ...same, renderId: "r-1" };
    const id = await approved(IG, draft, { productIds: ["p-1"], campaignId: campaign.id, scheduledFor: when, brief: { goal: "sales", requestId: "paid-1", note: "for the writer" } });
    const before = await row(id);
    const made = await copy(id);
    expect(made).toMatchObject({ status: 201, body: { repeated: false } });
    const fb = await row(made.body.id);
    expect(fb).toMatchObject({ channel: FB, status: "DRAFT_REVIEW", title: "Oak table", productIds: ["p-1"], campaignId: campaign.id, ownerId: owner, scheduledFor: when, byHand: false });
    expect(fb.brief).toEqual({ goal: "sales", group: id });
    expect(fb.versions).toHaveLength(1);
    expect(fb.versions[0]).toMatchObject({ version: 1, createdBy: owner, body: same });
    expect(fb.versions[0]!.body).not.toHaveProperty("renderId");
    expect(await prisma.approvalDecision.count({ where: { contentItemId: fb.id } })).toBe(0);
    expect(await row(id)).toEqual(before);
    expect(vi.mocked(startAgentRun).mock.calls.map(([c]) => c)).toEqual([expect.objectContaining({ agentKey: "quality", input: { itemId: fb.id, version: 1 } })]);
    expect(await prisma.auditEvent.findFirst({ where: { entityId: fb.id, action: "content.create" } })).toMatchObject({ actorUserId: owner, metadata: { channel: FB, copyOf: id } });
    expect(await prisma.auditEvent.count({ where: { entityId: fb.id, action: "content.date.set" } })).toBe(1); // its date's history
    // Each says the other is there.
    expect(JSON.stringify((await see(id)).alsoOn)).toContain(fb.id);
    expect(JSON.stringify((await see(fb.id)).alsoOn)).toContain(id);
  });

  it("no frame is prepared again and no source is looked up: a photo gone from the library doesn't matter", async () => {
    const id = await approved(IG);
    expect((await copy(id)).status).toBe(201);
    expect(vi.mocked(mediaExists).mock.calls.map(([k]) => k).sort()).toEqual([key("f0.jpg"), key("f1.jpg"), key("f2.jpg")]);
    expect(getMediaBytes).not.toHaveBeenCalled();
    expect(putMedia).not.toHaveBeenCalled();
  });

  it("a past date isn't carried", async () => {
    const made = await copy(await approved(IG, body(), { scheduledFor: new Date(Date.now() - 86_400_000) }));
    expect((await row(made.body.id)).scheduledFor).toBeNull();
  });

  it("two presses at once make one; after deleting it a new one can be made", async () => {
    const id = await approved(IG);
    const both = await Promise.all([copy(id), copy(id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(both[0]!.body.id).toBe(both[1]!.body.id);
    expect(await facebookStories()).toBe(1);
    expect(startAgentRun).toHaveBeenCalledTimes(1);
    // Asked again it is given back, even with a newer draft or with the files out of reach.
    vi.mocked(mediaExists).mockRejectedValue(new Error("storage is down"));
    expect(await copy(id, 7)).toMatchObject({ status: 200, body: { id: both[0]!.body.id, repeated: true } });
    vi.mocked(mediaExists).mockResolvedValue(true);
    await deleteStory(me(), both[0]!.body.id);
    const again = await copy(id);
    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(both[0]!.body.id);
  });

  it("a new version saved while its files are looked up is refused", async () => {
    const id = await approved(IG);
    vi.mocked(mediaExists).mockImplementationOnce(async () => {
      await prisma.contentVersion.create({ data: { contentItemId: id, version: 2, createdBy: owner, body: body([frame(3), frame(4), frame(5)]) as Prisma.InputJsonValue } });
      return true;
    });
    expect(await copy(id)).toMatchObject({ status: 409, body: { code: "story.stale" } });
    expect(await facebookStories()).toBe(0);
    expect((await copy(id, 2)).status).toBe(201);
  });

  it("only a story waiting for approval, approved, scheduled or published is copied", async () => {
    for (const status of ["PLANNED", "BRIEF_READY", "DRAFT_REVIEW", "BLOCKED", "REJECTED", "CANCELLED"] as const) expect(await copy(await story(IG, status)), status).toMatchObject({ status: 409, body: { code: "story.notReady" } });
    for (const status of ["AWAITING_APPROVAL", "APPROVED", "SCHEDULED", "PUBLISHED"] as const) expect((await copy(await story(IG, status))).status, status).toBe(201);
  });

  const SAVE = "Frame 2 has no finished picture. Save the Instagram story again on the phone, then copy it.";
  const DUPLICATE = "Frame 2 has no finished picture. Duplicate it on the phone, save the duplicate, then copy that one.";
  const refused = async (id: string, code: string, detail: string) => {
    expect(await copy(id), detail).toMatchObject({ status: 409, body: { code, detail } });
    expect(await facebookStories()).toBe(0);
    expect(startAgentRun).not.toHaveBeenCalled();
  };

  it("frames that aren't finished are refused, and nothing is made", async () => {
    const bad = [frame(1, undefined, { renderedKey: undefined }), frame(1, undefined, { file: undefined }), frame(1, undefined, { renderedKey: `${ws}/${brand}/p1.jpg` }), frame(1, undefined, { renderedKey: `${ws}/${brand2}/stories/f1.jpg` }), frame(1, undefined, { renderedKey: key("../../x.jpg") }), frame(1, 5, { file }), frame(1, 0)];
    for (const f of bad) {
      await refused(await story(IG, "AWAITING_APPROVAL", body([frame(0), f, frame(2)])), "story.frameUnfinished", SAVE);
      await refused(await story(IG, "PUBLISHED", body([frame(0), f, frame(2)])), "story.frameUnfinished", DUPLICATE);
    }
    await refused(await story(IG, "APPROVED", body([frame(0), bad[0]!, frame(2)]), { byHand: true }), "story.frameUnfinished", DUPLICATE);
  });

  it("a file gone from storage is refused the same way; storage that doesn't answer says to try again", async () => {
    vi.mocked(mediaExists).mockImplementation(async (k) => k !== key("f1.jpg"));
    await refused(await story(IG, "AWAITING_APPROVAL"), "story.frameUnfinished", SAVE);
    await refused(await story(IG, "SCHEDULED"), "story.frameUnfinished", DUPLICATE);
    vi.mocked(mediaExists).mockRejectedValue(new Error("storage is down"));
    const res = await copy(await story(IG, "APPROVED"));
    expect(res).toMatchObject({ status: 503, body: { detail: "We couldn't check the story's pictures. Try again." } });
    expect(await facebookStories()).toBe(0);
  });

  it("a clip under 3 seconds is refused; 3 and 15 seconds are fine", async () => {
    await refused(await approved(IG, body([frame(0), frame(1, 2), frame(2)])), "story.clipShort", "Frame 2's clip is 2 seconds long. Facebook needs at least 3.");
    await refused(await approved(IG, body([frame(0), frame(1, 2.99), frame(2)])), "story.clipShort", "Frame 2's clip is 2.9 seconds long. Facebook needs at least 3.");
    expect((await copy(await approved(IG, body([frame(0), frame(1, 3), frame(2, 15)])))).status).toBe(201);
  });

  it("anything but a story of 3 to 5 frames is refused", async () => {
    for (const draft of [{ caption: "Oak" }, body([frame(0), frame(1)]), body([0, 1, 2, 3, 4, 5].map((i) => frame(i))), null]) await refused(await story(IG, "AWAITING_APPROVAL", draft), "story.cantCopy", "This story can't be copied.");
    for (const channel of [FB, "INSTAGRAM_POST"] as const) expect(await copy(await story(channel, "APPROVED")), channel).toMatchObject({ status: 404 });
  });

  it("the maker can't approve it where someone else can", async () => {
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: second, roleId: ownerRole } });
    const { id } = (await copy(await approved(IG))).body;
    await checked(id);
    await prisma.contentItem.update({ where: { id }, data: { status: "AWAITING_APPROVAL" } });
    expect((await approve(id, 1)).status).toBe(403);
    who.userId = second;
    expect((await approve(id, 1)).status).toBe(200);
  });

  it("refused: another brand, no right to create, the switch off", async () => {
    const id = await approved(IG);
    expect((await copy(id, 1, brand2)).status).toBe(404);
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: second, roleId: readerRole } });
    who.userId = second;
    expect((await copy(id)).status).toBe(403);
    who.userId = owner;
    on("another");
    expect(await copy(id)).toMatchObject({ status: 400, body: { code: "channel.off" } });
    expect(await facebookStories()).toBe(0);
  });
});

describe("the check's 3 seconds", () => {
  const files = (clip: number | undefined, channel?: string) => checkStory(body([frame(0), frame(1, clip), frame(2)]) as never, channel).find((r) => r.check === "Frame files")!;
  it("is Facebook's only, in the row about files", () => {
    expect(files(2.9, FB)).toMatchObject({ status: "blocker", note: "Frame 2 runs 2.9s, under Facebook's 3s." });
    for (const s of [3, 15, undefined]) expect(files(s, FB).status).toBe("pass");
    expect(checkStory(body([frame(0), frame(1, 0.5), frame(2)]) as never, IG)).toEqual(checkStory(body([frame(0), frame(1, 0.5), frame(2)]) as never));
    expect(files(0.5, IG).status).toBe("pass");
    expect(checkStory(body() as never, FB).map((r) => r.check)).toEqual(checkStory(body() as never).map((r) => r.check));
  });

  it("a Facebook story needs no link, only its CTA", () => {
    const cta = (more: object, channel: string) => checkStory(body(undefined, more) as never, channel).find((r) => r.check === "Link and CTA");
    expect(cta({ link: "" }, FB)).toMatchObject({ status: "pass", note: "The CTA is set." });
    expect(cta({ link: "", cta: "" }, FB)).toMatchObject({ status: "warn", note: "No CTA set." });
    expect(cta({ link: "" }, IG)).toMatchObject({ status: "warn", note: "No link set." });
  });

  it("the checker uses the story's own channel", async () => {
    const id = await story(FB, "DRAFT_REVIEW", body([frame(0), frame(1, 2), frame(2)]));
    await qualityAgent.run(ctx(), { itemId: id });
    expect((await row(id)).status).toBe("DRAFT_REVIEW");
  });
});

describe("posting a Facebook story by hand", () => {
  const download = (id: string, query = "", brandId = brand) => pack(new Request(`http://x/${query}`), params({ contentId: id, brandId }));
  beforeEach(() => on("")); // the switch is about posting by itself: these work without it

  it("is put down for a person, then registered as posted without a link", async () => {
    const id = await approved(FB);
    const at = new Date(Date.now() + 86_400_000);
    expect((await send(id, { action: "byHand", at: at.toISOString() })).status).toBe(200);
    expect(await row(id)).toMatchObject({ byHand: true, scheduledFor: at });
    expect((await send(id, { action: "postedByHand" })).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: "PUBLISHED", byHand: false, postUrl: null });
    expect(await prisma.auditEvent.findFirst({ where: { entityId: id, action: "content.publish.manual" } })).toMatchObject({ metadata: { kind: "story" } });
  });

  it("any link is refused for now, Instagram's own too; an Instagram story keeps its rule", async () => {
    const id = await approved(FB);
    for (const url of ["https://www.facebook.com/stories/123/456", "https://www.instagram.com/stories/oak/3141592653589793", "oak"]) {
      expect(await send(id, { action: "postedByHand", url })).toMatchObject({ status: 400, body: { code: "story.linkNotYet", detail: NOT_YET } });
    }
    expect((await row(id)).status).toBe("APPROVED");
    const ig = await approved(IG);
    expect(await send(ig, { action: "postedByHand", url: "https://www.facebook.com/stories/123/456" })).toMatchObject({ status: 400, body: { code: "story.linkInvalid" } });
  });

  it("the download has the frames and Facebook's steps; Instagram's stays as it is", async () => {
    vi.stubGlobal("fetch", vi.fn(async (u: string) => new Response(`bytes of ${u}`)));
    const steps = async (id: string) => {
      const files = unzipSync(new Uint8Array(await (await download(id, "?format=zip")).arrayBuffer()));
      expect(Object.keys(files).sort()).toEqual(["frame-1.jpg", "frame-2.jpg", "frame-3.jpg", "steps.txt"]);
      return new TextDecoder().decode(files["steps.txt"]);
    };
    const fb = await steps(await approved(FB));
    expect(fb).toContain("2. Open Facebook");
    expect(fb).not.toMatch(/instagram|sticker|link/i);
    expect(await steps(await approved(IG))).toBe("Link: https://oak.example/table\n\n1. Unzip the download and send the frames to your phone.\n2. Open Instagram, tap + and choose Story.\n3. Add the frames in order, frame-1 first, as one story.\n4. If the story has a link, add a Link sticker and paste it.\n5. Post it, then come back and tap “I posted it”.\n");
    expect(Object.keys(await (await download(await approved(IG))).json())).toEqual(["frames", "link"]);
  });

  it("another brand's story isn't found", async () => {
    const id = await approved(FB);
    expect((await download(id, "", brand2)).status).toBe(404);
    expect((await send(id, { action: "byHand", at: null }, brand2)).status).toBe(404);
    expect((await send(id, { action: "postedByHand" }, brand2)).status).toBe(404);
  });
});

describe("a Facebook story at its time", () => {
  const OUT = "2 of 4 frames are already on Facebook. The other 2 can't be posted while Facebook stories are switched off. Don't post the whole story again. Wait, or mark it as done.";
  const BOOKED = OUT.replace("Wait, or mark it as done.", "Cancel the schedule, then wait or mark it as done.");
  const NEVER = /nothing was posted|post it by hand|publish again/i;
  const four = () => body([frame(0), frame(1), frame(2), frame(3)]);
  const published = [0, 1].map((i) => ({ i, state: "published" as const, mediaId: `m${i}`, at: new Date().toISOString() }));
  /** An attempt on the Page; `out`: with two of the story's four frames posted earlier. */
  const attempt = async (id: string, out: boolean, status: "PARTIAL" | "SCHEDULED" = "SCHEDULED", runAt = new Date()) => {
    const v = await newest(id);
    await prisma.contentItem.update({ where: { id }, data: { status: "SCHEDULED", scheduledFor: runAt } });
    return prisma.publicationAttempt.create({ data: { ...scope(), contentItemId: id, contentVersionId: v.id, packageHash: packageHash({ id, channel: FB }, v), connectionId: pages.META!, provider: "META", status, target: { story: true, frames: 4, progress: out ? published : [] }, runAt, createdByUserId: owner } });
  };
  const after = (id: string) => prisma.publicationAttempt.findUniqueOrThrow({ where: { id }, include: { item: { select: { status: true } } } });
  const run = async (out: boolean, change: (id: string) => Promise<unknown> = async () => {}, draft = four()) => {
    const id = await approved(FB, draft);
    const a = await attempt(id, out);
    await change(id);
    await executePublication({ attemptId: a.id });
    return after(a.id);
  };
  const page = (data: object) => prisma.integrationConnection.update({ where: { id: pages.META! }, data });
  beforeEach(() => on());
  afterEach(() => page({ status: "ACTIVE", tokenExpiresAt: null, encryptedCredentials: encryptCredentials({ accessToken: "a" }, 1) }).then(() => {}));

  it("asks Instagram nothing, and Facebook refuses it for now before anything is sent", async () => {
    const a = await run(false);
    expect(a).toMatchObject({ status: "FAILED", item: { status: "APPROVED" }, error: "Facebook Reels and stories can't be posted from here yet. Nothing was posted." });
    expect((await run(true)).error).toBe("2 of 4 frames are posted. The next frame wasn't posted (Facebook Reels and stories can't be posted from here yet. Nothing more was posted.).");
  });

  it("the publisher is told the channel, and a story without its frames is refused", async () => {
    const real = PUBLISHERS.META!;
    const told = vi.fn(real);
    PUBLISHERS.META = told;
    try {
      await run(false);
    } finally {
      PUBLISHERS.META = real;
    }
    expect(told.mock.calls[0]![0]).toMatchObject({ channel: FB, story: { skip: [], frames: [0, 1, 2, 3].map((i) => ({ url: `https://signed.example/${key(`f${i}.jpg`)}`, kind: "photo" })) } });
    const plain = { text: "", title: "", altText: "", link: null, imageUrl: null, imageUrls: [], videoUrl: null, boardId: null };
    const frames = { frames: [], skip: [], onPublishing: vi.fn(), onPublished: vi.fn() };
    for (const p of [{ ...plain, channel: FB }, { ...plain, story: frames }]) await expect(real(p as never, { id: "1", token: "t" })).rejects.toThrow(/can't be posted from here yet/);
  });

  it("switched off since: says what is out, in the reason and in the notice", async () => {
    await prisma.notification.deleteMany({ where: { workspaceId: ws } }); // the stories above that didn't go out were told too
    const a = await run(true, async () => on(""));
    expect(a).toMatchObject({ status: "PARTIAL", item: { status: "SCHEDULED" }, error: OUT });
    const told = await prisma.notification.findMany({ where: { workspaceId: ws, kind: "PUBLISH_PROBLEM" } });
    expect(told.map((n) => (n.data as { message: string }).message)).toEqual([OUT]);
    await prisma.notification.deleteMany({ where: { workspaceId: ws } });
    const none = await run(false, async () => on(""));
    expect(none).toMatchObject({ status: "FAILED", error: "Posting to Facebook stories is switched off on this server. Nothing was posted. Post it by hand." });
    expect((await prisma.notification.findFirstOrThrow({ where: { workspaceId: ws } })).data).toMatchObject({ message: "Posting to this channel was switched off, so this post didn't go out. Nothing was posted. Post it by hand." });
    await prisma.notification.deleteMany({ where: { workspaceId: ws } });
  });

  it("Post the rest while switched off is refused at once, and nothing is booked", async () => {
    const id = await approved(FB, four());
    const a = await attempt(id, true, "PARTIAL");
    on("");
    expect(await send(id, { action: "postRest", attemptId: a.id })).toMatchObject({ status: 409, body: { code: "channel.off", detail: OUT } });
    expect(await attempts(id)).toHaveLength(1);
    expect((await after(a.id)).status).toBe("PARTIAL");
    on();
    const next = await postRest({ ...me(), itemId: id, attemptId: a.id });
    expect(next).toMatchObject({ provider: "META", status: "SCHEDULED", target: { progress: published } });
  });

  it("every other stop before the rest says nothing more was posted, and to press Post the rest", async () => {
    const sells = { ...four(), productIds: ["gone"] }; // names a product the catalogue no longer has
    const stops: [(id: string) => Promise<unknown>, string, string, typeof sells?][] = [
      [() => page({ status: "ERROR" }), "The account was disconnected or needs reconnecting. Nothing more was posted. Reconnect it in Settings → Connections. Then press Post the rest.", "The account was disconnected or needs reconnecting. Reconnect it in Settings → Connections, then publish again."],
      [async () => vi.mocked(accessToken).mockRejectedValueOnce(new ReconnectNeeded("x")), "Oak Page's access expired. Nothing more was posted. Reconnect it in Settings → Connections. Then press Post the rest.", "Oak Page's access expired. Reconnect it in Settings → Connections, then publish again."],
      [async () => vi.mocked(accessToken).mockRejectedValueOnce(new Error("x")), "Couldn't reach the platform to refresh the account's access. Nothing more was posted. Wait a moment. Then press Post the rest.", "Couldn't reach the platform to refresh the account's access. Nothing was posted. Try again."],
      [async () => {}, "Nothing more was posted. Fix that first. Then press Post the rest.", "Nothing was posted.", sells],
      [async () => vi.mocked(linkedProducts).mockRejectedValueOnce(new Error("database")), "Couldn't check the linked products. Nothing more was posted. Wait a moment. Then press Post the rest.", "Couldn't check the linked products. Nothing was posted. Try again.", sells],
    ];
    for (const [stop, rest, none, draft] of stops) {
      const a = await run(true, stop, draft);
      expect(a).toMatchObject({ status: "PARTIAL", item: { status: "SCHEDULED" } });
      expect(a.error).toContain(rest);
      expect(a.error).toMatch(/^2 of 4 frames are posted\. .* Then press Post the rest\.$/);
      expect(a.error).not.toMatch(NEVER);
      const plain = await run(false, stop, draft);
      expect(plain.status).toBe("FAILED");
      expect(plain.error).toContain(none);
      expect(plain.error).not.toContain("Nothing more");
      await page({ status: "ACTIVE" });
    }
  });

  it("the draft changed since: the rest can never go out, so only marking it as done is offered", async () => {
    const change = (id: string) => prisma.contentVersion.create({ data: { contentItemId: id, version: 2, createdBy: owner, body: four() as Prisma.InputJsonValue } });
    expect(await run(true, change)).toMatchObject({ status: "PARTIAL", error: "2 of 4 frames are posted. The draft changed, so the rest can't be posted. Mark the story as done." });
    expect(await run(false, change)).toMatchObject({ status: "FAILED", error: "The draft changed after approval. Approve the new version, then publish again." });
  });

  it("the warnings on a booked rest, and the refusal to move it, say the same", async () => {
    const later = new Date(Date.now() + 86_400_000);
    const warnings = async (id: string) => {
      const track = JSON.stringify(await trackIdeas(scope(), parseTrackQuery(new URLSearchParams()) as TrackQuery, { decide: true, accounts: false, runs: false }));
      return { list: (await items()).items.find((i: Json) => i.id === id).wontGoOut, preview: (await previewState(me(), id, new Set(PERMS)) as Json).wontGoOut, track };
    };
    const move = (id: string) => setPostDate({ ...me(), perms: new Set(PERMS), itemId: id, from: later, to: new Date(later.getTime() + 86_400_000), requestId: `move-${id}` });
    on("");
    const rest = await approved(FB, four());
    await attempt(rest, true, "SCHEDULED", later);
    expect(await warnings(rest)).toEqual({ list: BOOKED, preview: BOOKED, track: expect.stringContaining(BOOKED) });
    await expect(move(rest)).rejects.toMatchObject({ code: "date.notConnected", message: BOOKED });
    await prisma.contentItem.deleteMany({ where: { workspaceId: ws } });
    const whole = await approved(FB, four());
    await attempt(whole, false, "SCHEDULED", later);
    const said = wontGoOut("META", FB);
    expect(said).toContain("post it by hand");
    expect(await warnings(whole)).toEqual({ list: said, preview: said, track: expect.stringContaining(said) });
    await expect(move(whole)).rejects.toMatchObject({ message: "Posting to Facebook stories is switched off on this server. Cancel the schedule and post it by hand." });
  });

  it("a rest still booked says to cancel it first, in the summary too, and cancelling lets it be marked as done", async () => {
    const later = new Date(Date.now() + 86_400_000);
    const id = await approved(FB, four());
    const a = await attempt(id, true, "SCHEDULED", later);
    on("");
    const next = async () => ((await (await summary(new Request("http://x/"), params())).json()) as Json).channels.find((c: Json) => c.channel === FB).next.wontGoOut;
    expect(await next()).toBe(BOOKED);
    expect((await items()).items.find((i: Json) => i.id === id).wontGoOut).toBe(BOOKED);
    expect((await send(id, { action: "cancel", attemptId: a.id })).status).toBe(200);
    expect((await send(id, { action: "markDone", attemptId: a.id })).status).toBe(200);
    expect((await row(id)).status).toBe("PUBLISHED");
    await prisma.contentItem.deleteMany({ where: { workspaceId: ws } });
    await attempt(await approved(FB, four()), false, "SCHEDULED", later);
    expect(await next()).toBe(wontGoOut("META", FB));
  });

  it("one frame out, or one left, is said as one", () => {
    expect(wontGoOut("META", FB, { posted: 1, total: 3 })).toMatch(/^1 of 3 frames is already on Facebook\. The other 2 can't/);
    expect(wontGoOut("META", FB, { posted: 3, total: 4 })).toMatch(/^3 of 4 frames are already on Facebook\. The other one can't/);
    expect(wontGoOut("META", FB, { posted: 0, total: 4 })).toBe(wontGoOut("META", FB));
  });
});

describe("the version logged with the AI's calls", () => {
  it("is marked for a Facebook story only", async () => {
    for (const [channel, version] of [[FB, "18+fbstory"], [IG, "18"]] as const) {
      asked.length = 0;
      await qualityAgent.run(ctx(), { itemId: await story(channel, "DRAFT_REVIEW") });
      const back = await story(channel, "DRAFT_REVIEW");
      await decided(back, channel, "CHANGES_REQUESTED", "Shorter");
      await creatorAgent.run(ctx(), { itemId: back });
      expect(asked.map((c) => (c as unknown as { promptVersion: string }).promptVersion)).toEqual([version, version]);
    }
  });
});
