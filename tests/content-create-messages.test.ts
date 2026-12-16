import { beforeEach, describe, expect, it, vi } from "vitest";

// New post's refusals reach people as written (the web shows `detail`): each bad field gets a plain sentence, never Zod's own.
vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: vi.fn(async () => ({ workspaceId: "w1", brandId: "b1", userId: "u1" })) }));
vi.mock("@/server/agents/engine", () => ({ startAgentRun: vi.fn(), NothingToDoError: class extends Error {} }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));

import { POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";

const RID = "6f1c2c1e-6a43-4c1b-9a3e-2f1d5b7c8a90";
const send = async (b: unknown) => {
  const res = await POST(new Request("http://x", { method: "POST", body: JSON.stringify(b) }), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) });
  return { status: res.status, detail: ((await res.json()) as { detail?: string }).detail };
};
const yt = (extra: object = {}) => ({ channel: "YOUTUBE_VIDEO", title: "Oak care", description: "Three steps.", privacy: "unlisted", madeForKids: false, tags: [], source: { kind: "reel", id: "r1" }, ...extra });
const ig = (extra: object = {}) => ({ channel: "INSTAGRAM_POST", goal: "newArrival", product: { title: "Milo", photoKey: "w1/b1/a.jpg" }, ...extra });
const written = (extra: object = {}) => ({ channel: "FACEBOOK_POST", text: "Hello", ...extra });
const story = (extra: object = {}) => ({ channel: "INSTAGRAM_STORY", goal: "newArrival", productId: "p1", requestId: RID, ...extra });

// Zod's own wording ("Invalid input: expected boolean, received undefined", "Too big: expected string to have <=300 characters").
const RAW = /Invalid|expected|received|Too (big|small)|Required|Unrecognized/;

beforeEach(() => vi.clearAllMocks());

describe("New post's refusals in plain words", () => {
  it("a YouTube post without made for kids says YouTube needs the answer", async () => {
    expect(await send(yt({ madeForKids: undefined }))).toEqual({ status: 400, detail: "Say whether the video is made for kids (YouTube requires it)." });
  });
  it("a YouTube post without its video asks for one", async () => {
    expect((await send(yt({ source: undefined }))).detail).toBe("Choose the video: a Studio reel or a video you upload.");
    expect((await send(yt({ source: { kind: "file", id: "x" } }))).detail).toBe("Choose the video: a Studio reel or a video you upload.");
    expect((await send(yt({ source: { kind: "reel", id: "" } }))).detail).toBe("Choose the video: a Studio reel or a video you upload.");
  });
  it("a YouTube title over 300 gets YouTube's own limit", async () => {
    expect((await send(yt({ title: "x".repeat(301) }))).detail).toBe("The title takes 100 characters at most.");
  });

  const bad: [string, unknown][] = [
    ["no body", null],
    ["an unknown channel", { channel: "MYSPACE" }],
    ["a post without a goal", ig({ goal: undefined })],
    ["a post without a product", ig({ product: undefined })],
    ["a product without a name", ig({ product: { title: " ", photoKey: "k" } })],
    ["a product without a photo", ig({ product: { title: "Milo", photoKey: "" } })],
    ["a long direction", ig({ direction: "x".repeat(2001) })],
    ["a made-up request id", ig({ requestId: "nope" })],
    ["a date without its offset", ig({ scheduledFor: "2026-12-01T10:00" })],
    ["a written post without text", written({ text: undefined })],
    ["a written post too long", written({ text: "x".repeat(5001) })],
    ["a long pin title", written({ channel: "PINTEREST_PIN", pinTitle: "x".repeat(201) })],
    ["a long pin link", written({ channel: "PINTEREST_PIN", pinLink: "x".repeat(2001) })],
    ["eleven images", written({ photoKeys: Array.from({ length: 11 }, (_, i) => `k${i}`) })],
    ["a YouTube post without a title", yt({ title: undefined })],
    ["a long YouTube description", yt({ description: "x".repeat(10_001) })],
    ["a YouTube post without a description", yt({ description: undefined })],
    ["an unknown privacy", yt({ privacy: "friends" })],
    ["51 tags", yt({ tags: Array.from({ length: 51 }, (_, i) => `t${i}`) })],
    ["a long tag", yt({ tags: ["x".repeat(101)] })],
    ["a story without its product", story({ productId: undefined })],
    ["a story without a request id", story({ requestId: undefined })],
    ["a story without a goal", story({ goal: "party" })],
  ];
  it.each(bad)("%s is refused in a sentence", async (_, b) => {
    const { status, detail } = await send(b);
    expect(status).toBe(400);
    expect(detail).toMatch(/^[A-Z].*\.$/);
    expect(detail).not.toMatch(RAW);
  });
});
