import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
const run = vi.hoisted(() => vi.fn(async () => null));
vi.mock("@/server/agents/engine", () => ({ startAgentRun: run, NothingToDoError: class extends Error {} }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));

import { prisma } from "@/server/db/prisma";
import { POST as create } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { saveDraft } from "@/server/services/publishing";

/** New post's YouTube channel against a real database: the video only from this brand's own reel or verified upload. */
let ws: string;
let brand: string;
let other: string;
let reelId: string;
let otherReelId: string;
let landscape: string;
let vertical: string;
let pending: string;

const plan = (seconds: number, extra: object = {}) => ({
  title: "Oak", language: "fr", caption: "x", hashtags: [], scenes: [{ kind: "photo", photoKey: "k.jpg", onScreenText: "Oak", voiceText: "Oak table", seconds }], ...extra,
});

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-youtube-post" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "o", displayName: "O" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "editor", name: "editor", permissions: ["brand.read", "content.create"] } });
  const u = await prisma.user.create({ data: { email: "editor@youtube-post.test", name: "Editor" } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
  who.userId = u.id;
  const reel = async (b: string, videoKey: string, body: object) => {
    const i = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: b, title: "Reel", channel: "INSTAGRAM_REEL", studio: true, status: "APPROVED", productIds: ["p1"] } });
    await prisma.contentVersion.create({ data: { contentItemId: i.id, version: 1, body: { ...body, videoKey }, createdBy: u.id } });
    return i.id;
  };
  reelId = await reel(brand, `${ws}/${brand}/reel.mp4`, plan(30, { presenter: "p1" }));
  otherReelId = await reel(other, `${ws}/${other}/reel.mp4`, plan(30));
  const upload = async (data: object) =>
    (await prisma.mediaUpload.create({ data: { workspaceId: ws, brandId: brand, kind: "video", status: "VERIFIED", bytes: 1000, createdBy: u.id, key: `${ws}/${brand}/${Math.random().toString(36).slice(2)}.mp4`, ...data } })).id;
  landscape = await upload({ width: 1920, height: 1080, durationSec: 120 });
  vertical = await upload({ width: 1080, height: 1920, durationSec: 40 });
  pending = await upload({ status: "PENDING" });
});

const params = () => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const post = (b: object) =>
  create(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content`, { method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json" } }), params());
const yt = (source: object, more: object = {}) => ({ channel: "YOUTUBE_VIDEO", title: "Oak table care", description: "Three steps.", privacy: "unlisted", madeForKids: false, tags: ["oak"], source, ...more });
const latestBody = async (id: string) => (await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id }, orderBy: { version: "desc" } })).body as Record<string, unknown>;

describe("POST content, YouTube", () => {
  it("makes a Short from the brand's reel, carrying its video, products and AI disclosure, and asks for the check", async () => {
    const requestId = "6d2b8f1a-3c4e-4f6a-9b7c-1e2d3f4a5b6c";
    const res = await post(yt({ kind: "reel", id: reelId }, { requestId }));
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const item = await prisma.contentItem.findUniqueOrThrow({ where: { id } });
    expect(item).toMatchObject({ channel: "YOUTUBE_VIDEO", status: "DRAFT_REVIEW", title: "Oak table care", productIds: ["p1"], studio: false });
    expect(await latestBody(id)).toMatchObject({
      caption: "Three steps.", videoKey: `${ws}/${brand}/reel.mp4`, aiDisclosure: true, language: "fr",
      youtube: { title: "Oak table care", privacy: "unlisted", madeForKids: false, short: true, tags: ["oak"] },
    });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "quality", input: { itemId: id, version: 1 } }));
    const again = await post(yt({ kind: "reel", id: reelId }, { requestId }));
    expect(((await again.json()) as { id: string }).id).toBe(id);
  });

  it("derives the Short flag from an upload's shape", async () => {
    const land = (await (await post(yt({ kind: "upload", id: landscape }))).json()) as { id: string };
    expect((await latestBody(land.id)).youtube).toMatchObject({ short: false });
    const vert = (await (await post(yt({ kind: "upload", id: vertical }))).json()) as { id: string };
    expect((await latestBody(vert.id)).youtube).toMatchObject({ short: true });
  });

  it("refuses another brand's reel, an unverified upload and a missing made-for-kids answer", async () => {
    const before = await prisma.contentItem.count({ where: { channel: "YOUTUBE_VIDEO" } });
    expect((await post(yt({ kind: "reel", id: otherReelId }))).status).toBe(404);
    expect((await post(yt({ kind: "upload", id: pending }))).status).toBe(404);
    const { madeForKids: _m, ...noKids } = yt({ kind: "upload", id: vertical }) as Record<string, unknown>;
    expect((await post(noKids)).status).toBe(400);
    expect((await post(yt({ kind: "upload", id: vertical }, { title: "<b>" }))).status).toBe(400);
    expect(await prisma.contentItem.count({ where: { channel: "YOUTUBE_VIDEO" } })).toBe(before);
  });
});

describe("editing a YouTube post", () => {
  it("changes its settings field by field, keeps its video and Short flag, and refuses a bad title", async () => {
    const { id } = (await (await post(yt({ kind: "upload", id: vertical }))).json()) as { id: string };
    const scope = { workspaceId: ws, brandId: brand, userId: who.userId };
    const draft = { hook: "", caption: "Three steps, better.", hashtags: [], slides: [], script: [], pinTitle: "", altText: "" };
    await saveDraft({ ...scope, itemId: id, version: 1, body: { ...draft, youtube: { privacy: "public" } } });
    expect(await latestBody(id)).toMatchObject({
      caption: "Three steps, better.", videoKey: expect.stringMatching(/\.mp4$/),
      youtube: { title: "Oak table care", privacy: "public", madeForKids: false, short: true, tags: ["oak"] },
    });
    // A sent `short` is not in the edit's settings at all; the stored flag stays.
    await saveDraft({ ...scope, itemId: id, version: 2, body: { ...draft, youtube: { title: "New", short: false } as object } });
    expect((await latestBody(id)).youtube).toMatchObject({ title: "New", short: true });
    await expect(saveDraft({ ...scope, itemId: id, version: 3, body: { ...draft, youtube: { title: "" } } })).rejects.toThrow(/title/);
  });
});
