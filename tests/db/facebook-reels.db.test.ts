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
import { GET as view, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { POST as unsaved } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/preview/route";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { setPostDate } from "@/server/services/post-date";
import { executePublication, packageHash } from "@/server/services/publishing";
import { channelsOff } from "@/server/services/x-allowed";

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
