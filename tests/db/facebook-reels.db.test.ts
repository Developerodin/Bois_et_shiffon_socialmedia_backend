import { randomUUID } from "node:crypto";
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
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`), mediaExists: vi.fn(async () => true) }));

import type { ContentChannel, Prisma } from "@prisma/client";
import { GET as list, POST as create } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { GET as view, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { POST as unsaved } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/preview/route";
import { GET as startPlan, POST as sendPlan } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/[opportunityId]/plan/route";
import { briefAgent } from "@/server/agents/definitions/brief";
import { NothingToDoError } from "@/server/agents/engine";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { setPostDate } from "@/server/services/post-date";
import { executePublication, packageHash } from "@/server/services/publishing";
import { channelsOff, wontGoOut } from "@/server/services/x-allowed";

/** Facebook Reels, release 1: made, edited, approved and planned by Facebook's own rules. Nothing is sent anywhere. */
const PERMS = ["brand.read", "content.read", "content.create", "content.approve", "publish.execute"];
const perms = new Set(PERMS);
const REEL = "FACEBOOK_REEL", IG = "INSTAGRAM_REEL", POST = "FACEBOOK_POST";
let ws: string;
let brand: string;
let brand2: string;
let owner: string;
let client: string;
let clientRole: string;
const pages: Record<string, string> = {};
const scope = () => ({ workspaceId: ws, brandId: brand });
const params = (more: object = {}) => ({ params: Promise.resolve({ ...scope(), ...more }) as never });
const outside = vi.fn(async (): Promise<Response> => { throw new Error("no network in tests"); });
const soon = () => new Date(Date.now() + 2 * 86_400_000);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a route's answer, read field by field
type Json = any;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-fb-reels" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  brand2 = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  await prisma.brandProfile.create({ data: { ...scope(), timeZone: "UTC" } });
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: PERMS } });
  owner = (await prisma.user.create({ data: { email: "owner@fb-reels.test", name: "owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner, roleId: role.id } });
  clientRole = (await prisma.role.create({ data: { workspaceId: ws, slug: "client-reviewer", name: "Client reviewer", isSystem: true, permissions: ["brand.read", "content.read", "content.approve"] } })).id;
  client = (await prisma.user.create({ data: { email: "client@fb-reels.test", name: "client" } })).id;
  for (const provider of ["META", "INSTAGRAM"] as const) {
    pages[provider] = (await prisma.integrationConnection.create({
      data: { ...scope(), provider, externalAccountId: `acct-${provider}`, displayName: "Oak Page", status: "ACTIVE", scopes: [], connectedByUserId: owner, encryptedCredentials: encryptCredentials({ accessToken: "a" }, 1), credentialKeyVersion: 1 },
    })).id;
  }
});
beforeEach(async () => {
  who.userId = owner;
  outside.mockClear();
  vi.stubGlobal("fetch", outside);
  for (const m of ["warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await prisma.contentItem.deleteMany({ where: { workspaceId: ws } });
  // A second approver only where a test adds one: with one, nobody may approve their own draft.
  await prisma.workspaceMember.deleteMany({ where: { userId: client } });
});
afterEach(() => {
  expect(outside).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(channelsOff).mockReset(); // back to the real one
});

let n = 0;
/** A checked upload of the brand's, as youtube/uploads.ts leaves it. */
async function clip(more: { brandId?: string; status?: string; durationSec?: number | null; width?: number | null; height?: number | null } = {}) {
  const { brandId = brand, ...rest } = more;
  const key = `${ws}/${brandId}/clip-${++n}.mp4`;
  await prisma.mediaUpload.create({ data: { workspaceId: ws, brandId, key, kind: "reel", status: "VERIFIED", bytes: 1000, durationSec: 20, width: 1080, height: 1920, createdBy: owner, ...rest } });
  return key;
}
const words = (more: object = {}) => ({ hook: "", caption: "Oak table", hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [], ...more });
async function post(channel: ContentChannel, body: object, over: Partial<Prisma.ContentItemUncheckedCreateInput> = {}) {
  const item = await prisma.contentItem.create({ data: { ...scope(), title: "Oak", channel, status: "AWAITING_APPROVAL", brief: { written: true, handReel: true }, ...over } });
  await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: owner, body: body as Prisma.InputJsonValue } });
  return item.id;
}
/** The same post, approved on its latest draft. */
async function approved(channel: ContentChannel, body: object, over: object = {}) {
  const id = await post(channel, body, { ...over, status: "APPROVED" });
  const v = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id } });
  await prisma.approvalDecision.create({ data: { ...scope(), contentItemId: id, contentVersionId: v.id, verdict: "APPROVED", userId: owner, packageHash: packageHash({ id, channel }, v) } });
  return id;
}
const send = async (id: string, body: object, route = act): Promise<{ status: number; body: Json }> => {
  const res = await route(new Request("http://x/", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), params({ contentId: id }));
  return { status: res.status, body: await res.json() };
};
const see = async (id: string): Promise<Json> => (await view(new Request("http://x/"), params({ contentId: id }))).json();
const save = (id: string, version: number, more: object = {}, channel?: string) => send(id, { action: "edit", version, body: words(more), ...(channel ? { channel } : {}) });
const approve = (id: string, version: number, seen: Date | null = null) => send(id, { action: "decide", version, verdict: "APPROVED", seenScheduledFor: seen?.toISOString() ?? null, noAutoPublish: true });
const book = (id: string, version: number, provider = "META") => send(id, { action: "publish", version, connectionId: pages[provider], runAt: soon().toISOString() });
const row = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id }, include: { versions: { orderBy: { version: "desc" } } } });
const attempts = (contentItemId: string) => prisma.publicationAttempt.findMany({ where: { contentItemId }, orderBy: { createdAt: "asc" } });
/** As if the channel were on, whatever turns it on. */
const letThrough = () => void vi.mocked(channelsOff).mockResolvedValue(() => false);

/** The clips Facebook refuses, each with the words that say why. */
const UNFIT = [
  ["too long", { durationSec: 130 }, /2 min 10 s.*90 seconds/],
  ["too short", { durationSec: 2 }, /at least 3 seconds/],
  ["square", { width: 1080, height: 1080 }, /9:16/],
  ["small", { width: 360, height: 640 }, /540 × 960/],
  ["never measured", { durationSec: null }, /couldn't be read/],
] as const;

describe("a Facebook Reel's clip", () => {
  it.each(UNFIT)("%s: refused when saving, approving and booking, each time saying why; Instagram still takes it", async (_n, more, why) => {
    letThrough();
    const key = await clip(more);
    const saving = await save(await post(REEL, words()), 1, { videoKey: key });
    expect(saving).toMatchObject({ status: 400, body: { code: "reel.videoUnfit", title: expect.stringMatching(why) } });
    const waiting = await post(REEL, words({ videoKey: key }));
    expect(await approve(waiting, 1)).toMatchObject({ status: 400, body: { code: "reel.videoUnfit", title: expect.stringMatching(why) } });
    expect((await row(waiting)).status).toBe("AWAITING_APPROVAL");
    const ready = await approved(REEL, words({ videoKey: key }));
    const said = (await see(ready)).readiness.blockers;
    const booking = await book(ready, 1);
    expect(booking).toMatchObject({ status: 400, body: { code: "reel.videoUnfit", title: expect.stringMatching(why) } });
    expect(said).toEqual([{ code: "videoUnfit", message: booking.body.title, action: "chooseVideo" }]);
    expect(await attempts(ready)).toEqual([]);

    expect((await save(await post(IG, words()), 1, { videoKey: key })).status).toBe(200);
    const ig = await post(IG, words({ videoKey: key }));
    expect((await approve(ig, 1)).status).toBe(200);
    expect((await see(ig)).readiness).toEqual({ ready: true, blockers: [] });
    expect((await book(ig, 1, "INSTAGRAM")).status).toBe(200);
  });

  it("a good one is saved, approved, booked and moved, with exactly that video", async () => {
    letThrough();
    const id = await post(REEL, words());
    const key = await clip();
    expect((await save(id, 1, { videoKey: key })).status).toBe(200);
    expect((await approve(id, 2)).status).toBe(200);
    expect((await see(id)).readiness).toEqual({ ready: true, blockers: [] });
    expect((await book(id, 2)).status).toBe(200);
    expect((await attempts(id))[0]).toMatchObject({ status: "SCHEDULED", provider: "META", target: { videoKey: key, media: [] } });
    const at = (await row(id)).scheduledFor!;
    await setPostDate({ ...scope(), userId: owner, perms, itemId: id, from: at, to: new Date(at.getTime() + 3_600_000), requestId: "move-1234" });
    expect((await attempts(id)).map((a) => a.status)).toEqual(["CANCELLED", "SCHEDULED"]);
  });

  it("another brand's, an unchecked one and a missing one are refused as Instagram's are", async () => {
    letThrough();
    for (const key of [await clip({ brandId: brand2 }), await clip({ status: "REJECTED" }), `${ws}/${brand}/none.mp4`]) {
      expect((await save(await post(REEL, words()), 1, { videoKey: key })).body).toMatchObject({ code: "reel.videoUnknown", title: "Choose a video uploaded and checked for this brand" });
      expect((await approve(await post(REEL, words({ videoKey: key })), 1)).body.code).toBe("reel.videoUnknown");
      const id = await approved(REEL, words({ videoKey: key }));
      const booking = await book(id, 1);
      expect(booking.body.code).toBe("reel.videoUnknown");
      expect((await see(id)).readiness.blockers.map((b: Json) => [b.code, b.message])).toEqual([["videoUnknown", booking.body.title]]);
      // Approving an Instagram Reel doesn't look at its clip, as before: booking does.
      expect((await approve(await post(IG, words({ videoKey: key })), 1)).status).toBe(200);
    }
    const none = await approve(await post(REEL, words()), 1);
    expect(none.body).toMatchObject({ code: "reel.noVideo", title: "This reel has no video yet" });
  });

  it("gone unfit, swapped or taken away since it was booked: stopped before posting, and says so", async () => {
    letThrough();
    const booked = async () => {
      const key = await clip();
      const id = await approved(REEL, words({ videoKey: key }));
      expect((await book(id, 1)).status).toBe(200);
      return { id, key, attemptId: (await attempts(id))[0]!.id };
    };
    const outcome = async (b: { id: string; attemptId: string }) => {
      await executePublication({ attemptId: b.attemptId });
      expect((await row(b.id)).status).toBe("APPROVED");
      const [a] = await attempts(b.id);
      expect(a).toMatchObject({ status: "FAILED", error: expect.stringContaining("Nothing was posted"), externalId: null });
      return a!.error;
    };
    const long = await booked();
    await prisma.mediaUpload.update({ where: { key: long.key }, data: { durationSec: 91 } });
    expect(await outcome(long)).toMatch(/1 min 31 s.*90 seconds/);
    const gone = await booked();
    await prisma.mediaUpload.delete({ where: { key: gone.key } });
    expect(await outcome(gone)).toMatch(/isn't the approved draft's/);
    const swapped = await booked();
    await prisma.publicationAttempt.update({ where: { id: swapped.attemptId }, data: { target: { boardId: null, media: [], links: [], videoUrl: null, videoKey: await clip() } } });
    expect(await outcome(swapped)).toMatch(/isn't the approved draft's/);
    const fine = await booked();
    expect(await outcome(fine)).toMatch(/can't be posted from here yet/);
  });

  it("the approver sees the video, a client reviewer too", async () => {
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: client, roleId: clientRole } });
    const key = await clip();
    const id = await post(REEL, words({ videoKey: key, videoCarried: true }));
    const without = await post(REEL, words());
    for (const person of [owner, client]) {
      who.userId = person;
      expect(await see(id)).toMatchObject({ videoUrl: `https://signed.example/${key}`, hasVideo: true, videoCarried: true });
      expect(await see(without)).toMatchObject({ videoUrl: null, hasVideo: false });
    }
  });

  it("an unsaved draft says the same as the saved one", async () => {
    letThrough();
    const id = await post(REEL, words());
    const show = async (key: string) => (await send(id, { body: words({ videoKey: key }) }, unsaved as never)).body.unsaved.readiness.blockers.map((b: Json) => b.code);
    expect(await show(await clip({ durationSec: 130 }))).toEqual(["approval", "videoUnfit"]);
    expect(await show(await clip())).toEqual(["approval"]);
  });
});

/** Turns Reels on as the server's setting does: for one workspace, or everyone. */
const on = (setting = ws) => void vi.stubEnv("FACEBOOK_REELS_ENABLED", setting);
const make = async (body: object, workspaceId = ws) => {
  const res = await create(new Request("http://x/", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), params({ workspaceId }));
  return { status: res.status, body: (await res.json()) as Json };
};
const items = async (query = "") => (await (await list(new Request(`http://x/api${query}`), params())).json()) as Json;
const group = () => randomUUID();

describe("the switch, FACEBOOK_REELS_ENABLED", () => {
  const off = async (workspaceId: string) => (await channelsOff(workspaceId))("META", REEL);
  it("empty: off for everyone; a list: on for those only; true: on for everyone; stories and posts don't follow it", async () => {
    for (const [setting, mine, theirs] of [["", true, true], ["  ", true, true], [ws, false, true], [`x, ${ws} ,y`, false, true], ["true", false, false], [ws.slice(1), true, true]] as const) {
      on(setting);
      expect([await off(ws), await off("another")], JSON.stringify(setting)).toEqual([mine, theirs]);
      expect([(await channelsOff(ws))("META", "FACEBOOK_STORY"), (await channelsOff(ws))("META", POST), (await channelsOff(ws))("META")]).toEqual([true, false, false]);
    }
    on("");
    expect(wontGoOut("META", REEL)).toContain("posting to Facebook Reels is switched off on this server");
    on("another");
    expect(wontGoOut("META", REEL)).toContain("posting to Facebook Reels is switched off for this workspace");
    expect(wontGoOut("META", "FACEBOOK_STORY")).toContain("switched off on this server");
  });

  it("the content list and a post say it is on, and nothing when it isn't", async () => {
    const id = await post(IG, words());
    const answers = async () => [await items(), await items("?product=none"), await see(id)].map((a) => a.facebookReels);
    expect(await answers()).toEqual([undefined, undefined, undefined]);
    on("another");
    expect(await answers()).toEqual([undefined, undefined, undefined]);
    for (const setting of [ws, "true"]) {
      on(setting);
      expect(await answers()).toEqual([true, true, true]);
    }
  });

  it("?only=features says it without the posts", async () => {
    await post(IG, words());
    expect(await items("?only=features")).toEqual({});
    on();
    expect(await items("?only=features")).toEqual({ facebookReels: true });
  });
});

describe("a Facebook Reel made in New post", () => {
  const asked = (more: object = {}): Json => ({ channel: REEL, text: "Oak table", requestId: group(), ...more });
  it("needs the switch", async () => {
    for (const setting of ["", "another"]) {
      on(setting);
      expect(await make(asked())).toMatchObject({ status: 400, body: { code: "channel.off" } });
    }
    expect(await prisma.contentItem.count({ where: { workspaceId: ws } })).toBe(0);
  });
  it("is a person's Reel, dated, with its clip; the same request makes one", async () => {
    on();
    const body = asked({ videoKey: await clip(), scheduledFor: soon().toISOString() });
    const [a, b] = await Promise.all([make(body), make(body)]);
    expect(a.body.id).toBe(b.body.id);
    expect((await make(body)).body).toEqual({ id: a.body.id, repeated: true });
    expect(await prisma.contentItem.count({ where: { workspaceId: ws } })).toBe(1);
    const made = await row(a.body.id);
    expect(made).toMatchObject({ channel: REEL, status: "AWAITING_APPROVAL", brief: { written: true, handReel: true }, scheduledFor: new Date(body.scheduledFor!) });
    expect(made.versions[0]!.body).toMatchObject({ caption: "Oak table", videoKey: body.videoKey, photoKeys: [] });
    expect((await approve(a.body.id, 1, made.scheduledFor)).status).toBe(200);
  });
  it("may come without a clip, and past Instagram's 5 hashtags; an unfit clip, another brand's and an empty caption are refused", async () => {
    on();
    expect((await make(asked({ text: "Oak #a #b #c #d #e #f" }))).status).toBe(201);
    expect(await make(asked({ videoKey: await clip({ durationSec: 130 }) }))).toMatchObject({ status: 400, body: { code: "reel.videoUnfit" } });
    expect(await make(asked({ videoKey: await clip({ brandId: brand2 }) }))).toMatchObject({ status: 400, body: { code: "reel.videoUnknown" } });
    expect((await make(asked({ text: " " }))).status).toBe(400);
    expect((await make({ ...asked(), channel: IG, text: "Oak #a #b #c #d #e #f" })).status).toBe(400);
  });
  it("needs content.create", async () => {
    on();
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: client, roleId: clientRole } });
    who.userId = client;
    expect((await make(asked())).status).toBe(403);
  });
});

describe("an Instagram Reel on Facebook too", () => {
  const tick = (id: string, more: object = {}) => send(id, { action: "addChannel", tick: "facebook", ...more });
  const reel = async (body: object = {}, over: object = {}) => post(IG, words({ hashtags: ["#oak"], videoKey: await clip(), ...body }), { brief: { written: true, handReel: true, alsoFacebook: true }, ...over });
  const marked = async (id: string) => ((await row(id)).brief as { alsoFacebook?: boolean }).alsoFacebook ?? false;
  const reels = () => prisma.contentItem.findMany({ where: { workspaceId: ws, channel: REEL }, include: { versions: true } });

  it("gets its own Reel: same caption, clip, products and date, to approve and book apart; the mark goes", async () => {
    on();
    const at = soon();
    const key = await clip();
    const id = await reel({ videoKey: key }, { scheduledFor: at, productIds: ["prod-x"], title: "Oak for Friday" });
    const made = await tick(id, { version: 1 });
    expect(made).toEqual({ status: 201, body: { id: expect.any(String), repeated: false } });
    const copy = await row(made.body.id);
    expect(copy).toMatchObject({ channel: REEL, status: "AWAITING_APPROVAL", title: "Oak for Friday", productIds: ["prod-x"], scheduledFor: at, brief: { written: true, handReel: true, group: id } });
    expect(copy.versions[0]!.body).toMatchObject({ caption: "Oak table\n\n#oak", videoKey: key, photoKeys: [] });
    expect(await marked(id)).toBe(false);
    expect(await row(id)).toMatchObject({ status: "AWAITING_APPROVAL", scheduledFor: at });
    expect((await see(id)).alsoOn.map((p: Json) => p.id)).toEqual([copy.id]);
  });

  it("an unfit or missing clip: made without one, saying why, and it can't go out until it has one; Instagram's is untouched", async () => {
    on();
    const id = await reel({ videoKey: await clip({ durationSec: 130 }) });
    const before = await row(id);
    const made = await tick(id);
    expect(made).toMatchObject({ status: 201, body: { repeated: false, needsClip: expect.stringMatching(/2 min 10 s.*90 seconds/) } });
    const fb = made.body.id;
    expect((await row(fb)).versions[0]!.body).not.toHaveProperty("videoKey");
    expect((await row(id)).versions).toEqual(before.versions);
    expect((await row(id)).status).toBe(before.status);
    // Asked again (the first answer was lost): the same post, still saying what it needs.
    expect(await tick(id)).toEqual({ status: 200, body: { id: fb, repeated: true, needsClip: made.body.needsClip } });

    expect((await approve(fb, 1)).body.code).toBe("reel.noVideo");
    expect((await book(await approved(REEL, words()), 1)).body.code).toBe("reel.noVideo");
    expect((await save(fb, 1, { videoKey: await clip() })).status).toBe(200);
    expect((await tick(id)).body).toEqual({ id: fb, repeated: true });
    expect((await approve(fb, 2)).status).toBe(200);
    expect((await book(fb, 2)).status).toBe(200);
    expect((await attempts(fb)).map((a) => a.status)).toEqual(["SCHEDULED"]);

    const none = await tick(await post(IG, words()));
    expect(none.body.needsClip).toBe("This reel has no video yet");
  });

  it("two at once make one; a copy that was there already takes the mark off too", async () => {
    on();
    const id = await reel();
    const [a, b] = await Promise.all([tick(id), tick(id)]);
    expect(a.body.id).toBe(b.body.id);
    expect(await reels()).toHaveLength(1);
    await prisma.contentItem.update({ where: { id }, data: { brief: { written: true, handReel: true, alsoFacebook: true } } });
    expect((await tick(id)).body).toEqual({ id: a.body.id, repeated: true });
    expect(await marked(id)).toBe(false);
  });

  it("one turned down, not checked yet, with claims to confirm, or an older draft isn't copied, and keeps its mark", async () => {
    on();
    for (const [id, more] of [[await reel({}, { status: "REJECTED" })], [await reel({}, { status: "PLANNED" })], [await reel({ needsConfirmation: ["Solid oak"] })], [await reel(), { version: 9 }]] as [string, object?][]) {
      expect((await tick(id, more)).status).toBe(409);
      expect(await marked(id)).toBe(true);
    }
    expect(await reels()).toEqual([]);
  });

  it("a video carried over from an earlier draft is settled by the approval before it is copied", async () => {
    on();
    expect((await tick(await reel({ videoCarried: true }))).status).toBe(409);
    expect(await reels()).toEqual([]);
    expect((await tick(await reel({ videoCarried: true }, { status: "APPROVED" }))).status).toBe(201);
  });

  it("switched off, a Studio Reel, another brand and a missing right are refused; without a tick it is only marked", async () => {
    const id = await reel();
    for (const setting of ["", "another"]) {
      on(setting);
      expect(await tick(id)).toMatchObject({ status: 400, body: { title: "Only a post with text and pictures can be put on other channels." } });
    }
    on();
    expect((await tick(await reel({}, { studio: true }))).status).toBe(400);
    const theirs = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand2, title: "Oak", channel: IG, status: "AWAITING_APPROVAL" } });
    expect((await tick(theirs.id)).status).toBe(404);
    expect((await tick(id)).status).toBe(201);
    expect(await send(id, { action: "addChannel" })).toEqual({ status: 200, body: { id, repeated: false } });
    expect(await marked(id)).toBe(true);
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: client, roleId: clientRole } });
    who.userId = client;
    expect((await tick(id)).status).toBe(403);
    expect(await reels()).toHaveLength(1);
  });
});

describe("a Facebook post's type", () => {
  const makeMain = (id: string, version: number, from: number) => send(id, { action: "makeMain", version, from });
  const typesOf = async (id: string) => (await items(`?id=${id}`)).items[0].changeTypes;
  const preview = (id: string, channel: string) => send(id, { channel, body: words() }, unsaved as never);

  it("to a Reel and back: each is a new version, and no approval holds", async () => {
    on();
    const at = soon();
    const id = await post(POST, words(), { brief: { written: true }, scheduledFor: at });
    expect((await approve(id, 1, at)).status).toBe(200);
    expect(await typesOf(id)).toEqual([REEL]);
    expect((await preview(id, REEL)).body.item.channel).toBe(REEL);
    const key = await clip();
    expect((await save(id, 1, { videoKey: key, script: ["One"] }, REEL)).status).toBe(200);
    expect(await row(id)).toMatchObject({ channel: REEL, status: "AWAITING_APPROVAL", brief: { handReel: true } });
    expect(await see(id)).toMatchObject({ approvalValid: false, videoUrl: expect.any(String) });
    expect((await approve(id, 2, at)).status).toBe(200);
    expect((await see(id)).approvalValid).toBe(true);
    expect(await typesOf(id)).toEqual([POST]);
    expect((await save(id, 2, {}, POST)).status).toBe(200);
    const now = await row(id);
    expect(now).toMatchObject({ channel: POST, status: "AWAITING_APPROVAL", brief: { written: true } });
    expect(now.brief).not.toHaveProperty("handReel");
    expect(now.versions[0]!.body).toMatchObject({ script: [] });
    expect(now.versions[0]!.body).not.toHaveProperty("videoKey");
    expect((await see(id)).approvalValid).toBe(false);
    expect((await makeMain(id, 3, 2)).status).toBe(200);
    expect((await row(id)).channel).toBe(REEL);
  });

  it("an unfit clip is refused as the post becomes a Reel", async () => {
    on();
    const id = await post(POST, words(), { brief: {} });
    expect((await save(id, 1, { videoKey: await clip({ width: 1920, height: 1080 }) }, REEL)).body.code).toBe("reel.videoUnfit");
    expect(await row(id)).toMatchObject({ channel: POST, versions: [{ version: 1 }] });
  });

  it("switched off: only from a Reel to a post, and an older Reel version doesn't come back", async () => {
    on();
    const id = await post(REEL, words({ videoKey: await clip() }));
    const plain = await post(POST, words(), { brief: {} });
    for (const setting of ["", "another"]) {
      on(setting);
      expect([await typesOf(id), await typesOf(plain)]).toEqual([[POST], []]);
      expect((await save(plain, 1, {}, REEL)).body.code).toBe("type.notHere");
      expect((await preview(plain, REEL)).body.code).toBe("type.notHere");
    }
    expect((await save(id, 1, {}, POST)).status).toBe(200);
    expect(await makeMain(id, 2, 1)).toMatchObject({ status: 409, body: { code: "channel.off" } });
    expect(await row(id)).toMatchObject({ channel: POST, versions: [{ version: 2 }, { version: 1 }] });
    on();
    expect((await makeMain(id, 2, 1)).status).toBe(200);
  });
});

describe("Plan post", () => {
  const idea = async () => (await prisma.opportunity.create({ data: { ...scope(), dedupeKey: randomUUID(), title: "Oak in winter", summary: "s", angle: "One cloth", reason: "r", decision: "RECOMMEND", channels: [IG], score: 50, status: "SHORTLISTED" } })).id;
  const start = async (opportunityId: string): Promise<Json> => (await startPlan(new Request("http://x/"), params({ opportunityId }))).json();
  const slot = (more: object = {}) => ({ channel: REEL, connectionId: null, scheduledFor: soon().toISOString(), ...more });
  const plan = async (opportunityId: string, posts: object[]) => {
    const res = await sendPlan(new Request("http://x/", { method: "POST", body: JSON.stringify({ requestId: randomUUID(), posts }) }), params({ opportunityId }));
    return { status: res.status, body: (await res.json()) as Json };
  };

  it("offers a Facebook Reel only where they are on, with the Page and a suggested day, beside the ones it had", async () => {
    const id = await idea();
    const before = (await start(id)).channels.map((c: Json) => c.channel);
    expect(before).toHaveLength(9);
    on("another");
    expect((await start(id)).channels.map((c: Json) => c.channel)).toEqual(before);
    on();
    const { channels } = await start(id);
    expect(channels.filter((c: Json) => c.channel !== REEL).map((c: Json) => c.channel)).toEqual(before);
    const reel = channels.find((c: Json) => c.channel === REEL);
    expect(reel).toMatchObject({ byHand: false, accounts: [{ connectionId: pages.META, name: "Oak Page" }], next: expect.any(String) });
    expect([1, 4]).toContain(new Date(reel.next).getUTCDay());
  });

  it("plans one, on its date and account, for the person to write: the agents leave it", async () => {
    on();
    const id = await idea();
    const at = soon().toISOString();
    const made = await plan(id, [slot({ connectionId: pages.META, scheduledFor: at })]);
    expect(made).toMatchObject({ status: 201, body: { posts: [{ channel: REEL, status: "PLANNED" }] } });
    const it = await row(made.body.posts[0].id);
    expect(it).toMatchObject({ channel: REEL, status: "PLANNED", opportunityId: id, connectionId: pages.META, scheduledFor: new Date(at), brief: { angle: "One cloth", handReel: true }, versions: [] });
    const run = briefAgent.run({ runId: "r", brand: { ...scope(), displayName: "B" }, log: async () => {}, ai: { generateObject: async ({ mock }: { mock: unknown }) => mock } } as never, {} as never);
    await expect(run).rejects.toThrow(NothingToDoError);
    // The person's first draft of it, with the clip, waits for approval.
    expect((await save(it.id, 0, { videoKey: await clip() })).status).toBe(200);
    expect(await row(it.id)).toMatchObject({ status: "AWAITING_APPROVAL", channel: REEL });
  });

  it("is refused where they are off; on, one post on every channel fits and one more doesn't", async () => {
    const id = await idea();
    for (const setting of ["", "another"]) {
      on(setting);
      expect(await plan(id, [slot()])).toMatchObject({ status: 422, body: { code: "bad_channel" } });
    }
    expect(await prisma.contentItem.count({ where: { opportunityId: id } })).toBe(0);
    on();
    const every = (await start(id)).channels.map((c: Json) => slot({ channel: c.channel }));
    expect(every).toHaveLength(10);
    expect((await plan(id, [...every, slot()])).status).toBe(422);
    expect((await plan(id, every)).body.posts).toHaveLength(10);
  });
});
