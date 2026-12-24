import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", async (orig) => ({ ...(await orig<object>()), kickRunner: vi.fn() }));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k.split("/").pop()}`) }));
vi.mock("@/server/stories/service", async (orig) => ({ ...(await orig<object>()), saveStoryVersion: vi.fn(async () => ({ status: "saved", version: 2 })) }));

import type { Prisma } from "@prisma/client";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { qualityAgent } from "@/server/agents/definitions/quality";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { executePublication, packageHash, postRest, schedulePublication } from "@/server/services/publishing";

/**
 * What an Instagram story sends, to Instagram and to the AI, word for word and in order, as recorded before Facebook
 * stories shared its code (2026-12-24). A difference here is a change to Instagram stories.
 */
let ws: string;
let brand: string;
let conn: string;
const scope = () => ({ workspaceId: ws, brandId: brand });
type Call = { schemaName: string; system: string; prompt: string; mock: unknown };
let asked: Call[] = [];
const ctx = () => ({ runId: "test-run", brand: { ...scope(), displayName: "Oak & Co", websiteUrl: "https://oak.example" }, log: vi.fn(async () => {}), ai: { generateObject: async (c: Call) => (asked.push(c), c.mock) } }) as never;
const said = () => asked.map(({ schemaName, system, prompt }) => ({ schemaName, system, prompt: prompt.replaceAll(ws, "<ws>").replaceAll(brand, "<brand>") }));

const file = { width: 1080, height: 1920, bytes: 1000 };
const body = (clipAt = -1) => ({
  frames: [0, 1, 2].map((i) => ({
    label: "Nouveau", headline: `Table ${i}`, body: "", source: { kind: "library", id: `p${i}` }, mediaKey: `${ws}/${brand}/p${i}.jpg`, rights: { kind: "owned" }, aiMark: false,
    ...(i === clipAt ? { mediaKind: "video", renderedKey: `${ws}/${brand}/stories/f${i}.mp4`, file: { ...file, durationSec: 5 } } : { mediaKind: "photo", renderedKey: `${ws}/${brand}/stories/f${i}.jpg`, file }),
  })),
  cta: "Lien en bio", link: "https://oak.example/table", hook: "Table 0", productIds: [], brandMark: false,
});
async function story(status: "BRIEF_READY" | "DRAFT_REVIEW" | "APPROVED", draft?: object) {
  const item = await prisma.contentItem.create({ data: { ...scope(), title: "Oak table", channel: "INSTAGRAM_STORY", status, brief: { goal: "sales" } } });
  if (!draft) return { id: item.id, version: null };
  const version = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: "agent", body: draft as Prisma.InputJsonValue } });
  if (status === "APPROVED") {
    await prisma.approvalDecision.create({ data: { ...scope(), contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId: "someone", packageHash: packageHash({ id: item.id, channel: "INSTAGRAM_STORY" }, version) } });
  }
  return { id: item.id, version };
}

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ig-same" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  await prisma.brandProfile.create({ data: { ...scope(), timeZone: "UTC", websiteUrl: "https://oak.example" } });
  conn = (await prisma.integrationConnection.create({ data: { ...scope(), provider: "INSTAGRAM", externalAccountId: "ig1", displayName: "oak", status: "ACTIVE", scopes: [], connectedByUserId: "someone", encryptedCredentials: encryptCredentials({ accessToken: "tok" }, 1), credentialKeyVersion: 1 } })).id;
});
beforeEach(async () => {
  asked = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await prisma.contentItem.deleteMany({ where: { workspaceId: ws } });
});

describe("the AI's instructions for an Instagram story", () => {
  it("a first draft", async () => {
    await story("BRIEF_READY");
    await creatorAgent.run(ctx(), {});
    expect(said()).toMatchSnapshot();
  });
  it("a rewrite after ask for changes", async () => {
    const { id, version } = await story("DRAFT_REVIEW", body(1));
    await prisma.approvalDecision.create({ data: { ...scope(), contentItemId: id, contentVersionId: version!.id, verdict: "CHANGES_REQUESTED", note: "Shorter", userId: "someone", packageHash: "x" } });
    await creatorAgent.run(ctx(), { itemId: id });
    expect(said()).toMatchSnapshot();
  });
  it("the quality check, and its rows", async () => {
    const { id } = await story("DRAFT_REVIEW", body(1));
    await qualityAgent.run(ctx(), { itemId: id });
    expect(said()).toMatchSnapshot();
    expect((await prisma.qualityCheck.findFirstOrThrow({ where: { version: { contentItemId: id } } })).results).toMatchSnapshot();
  });
});

describe("what an Instagram story sends to Instagram", () => {
  /** Every request in order; frame f<i> becomes container c<i>, then media m<i>. */
  let sent: string[] = [];
  let room = 100;
  let refuse = -1;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const instagram = async (url: string, init?: RequestInit) => {
    const params = Object.fromEntries(new URLSearchParams(init?.body as URLSearchParams | undefined));
    sent.push(`${init?.method ?? "GET"} ${url} ${JSON.stringify(params)}`);
    if (url.includes("content_publishing_limit")) return json({ data: [{ config: { quota_total: 100, quota_duration: 86400 }, quota_usage: 100 - room }] });
    if (/\/media$/.test(url)) return json({ id: `c${/f(\d)\./.exec(params.image_url ?? params.video_url!)![1]}` });
    if (/\/media_publish$/.test(url)) return params.creation_id === `c${refuse}` ? json({ error: { message: "Media not ready" } }, 400) : json({ id: `m${params.creation_id!.slice(1)}` });
    if (url.includes("status_code")) return json({ status_code: "FINISHED" });
    return json({ permalink: "https://www.instagram.com/stories/oak/m0/" });
  };
  beforeEach(() => {
    [sent, room, refuse] = [[], 100, -1];
    vi.stubGlobal("fetch", vi.fn(instagram));
  });
  const book = async () => {
    const { id } = await story("APPROVED", body(1));
    const a = await schedulePublication({ ...scope(), userId: "someone", itemId: id, version: 1, connectionId: conn });
    return { id, attemptId: a.id };
  };
  const kept = async (attemptId: string) => {
    const a = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: attemptId }, include: { item: { select: { status: true } } } });
    const text = JSON.stringify({ status: a.status, item: a.item.status, error: a.error, externalId: a.externalId, externalUrl: a.externalUrl, target: a.target });
    return JSON.parse(text.replace(/\d{4}-\d\d-\d\d(T[\d:.]+Z| \d\d:\d\d UTC)/g, "<time>"));
  };

  it("photo, clip, photo", async () => {
    const { attemptId } = await book();
    await executePublication({ attemptId });
    expect({ sent, kept: await kept(attemptId) }).toMatchSnapshot();
  });
  it("the last frame refused, then the rest", async () => {
    refuse = 2;
    const { id, attemptId } = await book();
    await executePublication({ attemptId });
    expect({ sent, kept: await kept(attemptId) }).toMatchSnapshot();
    [sent, refuse] = [[], -1];
    const rest = await postRest({ ...scope(), userId: "someone", itemId: id, attemptId });
    await executePublication({ attemptId: rest.id });
    expect({ sent, kept: await kept(rest.id) }).toMatchSnapshot();
  });
  it("no room in the day's limit", async () => {
    room = 2;
    const { attemptId } = await book();
    await executePublication({ attemptId });
    expect({ sent, kept: await kept(attemptId) }).toMatchSnapshot();
  });
});
