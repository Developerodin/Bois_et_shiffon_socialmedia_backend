import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`) }));

import type { ContentChannel, IntegrationProvider } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { encryptCredentials } from "@/server/crypto/credentials";
import { executePublication, packageHash, releaseState, schedulePublication } from "@/server/services/publishing";

/**
 * Refusals that need a person outside the post (refusalKind), from the platform's answer to the attempt, the account and
 * the release state, against a real database with the platforms stubbed: nothing is sent anywhere.
 */
let ws: string;
let brand: string;
let userId: string;

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-publish-refusals" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  userId = (await prisma.user.create({ data: { email: "pub@publish-refusals.test", name: "Pub" } })).id;
});
afterEach(() => vi.unstubAllGlobals());

const scope = () => ({ workspaceId: ws, brandId: brand });
async function account(provider: IntegrationProvider) {
  return (await prisma.integrationConnection.create({
    data: {
      workspaceId: ws, brandId: brand, provider, externalAccountId: `acct-${provider}-${Math.random()}`, displayName: "Bois", status: "ACTIVE", scopes: [], connectedByUserId: userId,
      encryptedCredentials: encryptCredentials({ accessToken: "tok" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    },
  })).id;
}
async function approvedPost(channel: ContentChannel, photoKeys?: string[]) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Oak", channel, status: "APPROVED" } });
  const version = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: userId, body: { hook: "", caption: "Oak table.", hashtags: [], pinTitle: "Oak", ...(photoKeys ? { photoKeys } : {}) } } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId, packageHash: packageHash(item, version) } });
  return item.id;
}
/** A picture of this brand's, as the approved draft names it. */
const photo = () => `${ws}/${brand}/a.jpg`;
const answer = (status: number, body: object) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
const ALL = new Set(["publish.execute", "content.approve"]);

describe("a publish refused for a reason outside the post", () => {
  it("Meta's app/user refusal marks the account for reconnect, in plain words, with no ids stored or shown", async () => {
    const conn = await account("META");
    const itemId = await approvedPost("FACEBOOK_POST");
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    answer(400, { error: { message: "(#200) Cannot call API for app 1234567 on behalf of user 7654321", type: "OAuthException", code: 200 } });
    await executePublication({ attemptId: a.id });

    const done = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
    expect(done.status).toBe("FAILED");
    expect(done.error).toBe("Facebook needs reconnecting — Meta refused this account for our app (the app may not be active for it, or the person lost their role). An admin can add them to the Meta app, then reconnect.");
    expect(done.target).toMatchObject({ errorCode: "connection.reconnect" });
    const c = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } });
    expect(c).toMatchObject({ status: "ERROR", problem: "meta-app-access", lastError: "Meta refused this account for our app." });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("APPROVED");
    // The platform's words, ids and all, are in the server log only.
    expect(warn.mock.calls.flat().join(" ")).toMatch(/Cannot call API for app 1234567/);
    warn.mockRestore();

    const state = await releaseState(scope(), itemId, ALL, userId);
    expect(state.attempts[0]).toMatchObject({ code: "connection.reconnect", error: done.error });
    expect(JSON.stringify(state)).not.toMatch(/1234567|7654321/);
  });

  it("a post refused with an old token leaves the account alone once it was reconnected meanwhile", async () => {
    const conn = await account("META");
    const itemId = await approvedPost("FACEBOOK_POST");
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => {
      await prisma.integrationConnection.update({ where: { id: conn }, data: { encryptedCredentials: encryptCredentials({ accessToken: "reconnected" }, 1) } });
      return new Response(JSON.stringify({ error: { message: "Session expired", type: "OAuthException", code: 190 } }), { status: 400 });
    }));
    await executePublication({ attemptId: a.id });
    expect((await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("FAILED");
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ACTIVE");
  });

  it("Threads' expired token (190) asks for a reconnect in its own words", async () => {
    const conn = await account("THREADS");
    const itemId = await approvedPost("THREADS_POST");
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    answer(400, { error: { message: "Error validating access token: Session has expired", type: "OAuthException", code: 190, error_subcode: 460 } });
    await executePublication({ attemptId: a.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "FAILED", error: "Threads' access expired or was withdrawn — reconnect it.", target: expect.objectContaining({ errorCode: "connection.reconnect" }) });
    expect(await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).toMatchObject({ status: "ERROR", problem: "meta-password-changed" });
  });

  it("Pinterest's Trial access refusal says so and leaves the account connected", async () => {
    const conn = await account("PINTEREST");
    const itemId = await approvedPost("PINTEREST_PIN", [photo()]);
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, boardId: "b1", boardName: "Oak", mediaKeys: [photo()] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    answer(403, { code: 29, message: "Apps with Trial access may not create Pins in production. Please request Standard access." });
    await executePublication({ attemptId: a.id });

    const done = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
    expect(done).toMatchObject({ status: "FAILED", error: "Pinterest hasn't approved live posting for this app yet (Trial access). An admin needs Standard access; until then, Pinterest posts can't go out." });
    expect(done.target).toMatchObject({ boardId: "b1", errorCode: "pinterest.trialAccess" });
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ACTIVE");
    expect((await releaseState(scope(), itemId, ALL, userId)).attempts[0]).toMatchObject({ code: "pinterest.trialAccess" });
  });

  it("an attempt refused before codes were kept is worded the same when read", async () => {
    const conn = await account("PINTEREST");
    const itemId = await approvedPost("PINTEREST_PIN");
    await prisma.publicationAttempt.create({
      data: {
        workspaceId: ws, brandId: brand, contentItemId: itemId, contentVersionId: (await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: itemId } })).id, packageHash: "h",
        connectionId: conn, provider: "PINTEREST", target: { boardId: "b1" }, runAt: new Date(), createdByUserId: userId, status: "FAILED", error: "403 Apps with Trial access may not create Pins in production.",
      },
    });
    const meta = await account("META");
    const fbItem = await approvedPost("FACEBOOK_POST");
    await prisma.publicationAttempt.create({
      data: {
        workspaceId: ws, brandId: brand, contentItemId: fbItem, contentVersionId: (await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: fbItem } })).id, packageHash: "h",
        connectionId: meta, provider: "META", target: {}, runAt: new Date(), createdByUserId: userId, status: "FAILED", error: "400 (#200) Cannot call API for app 1234567 on behalf of user 7654321",
      },
    });
    expect((await releaseState(scope(), itemId, ALL, userId)).attempts[0]).toMatchObject({ code: "pinterest.trialAccess", error: expect.stringMatching(/^Pinterest hasn't approved live posting/) });
    const fb = await releaseState(scope(), fbItem, ALL, userId);
    expect(fb.attempts[0]).toMatchObject({ code: "connection.reconnect", error: expect.stringMatching(/^Facebook needs reconnecting/) });
    expect(JSON.stringify(fb)).not.toMatch(/1234567/);
  });

  it("Instagram's app/user refusal on a post is the same reconnect", async () => {
    const conn = await account("INSTAGRAM");
    const itemId = await approvedPost("INSTAGRAM_POST", [photo()]);
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, mediaKeys: [photo()] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    answer(400, { error: { message: "(#200) Cannot call API for app 1234567 on behalf of user 7654321", type: "OAuthException", code: 200 } });
    await executePublication({ attemptId: a.id });
    const done = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
    expect(done).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^Instagram needs reconnecting/) });
    expect(done.target).toMatchObject({ errorCode: "connection.reconnect" });
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ERROR");
  });

  it("an attempt scheduled before the approved-pictures rule, with links or other uploads, is stopped before anything is sent", async () => {
    const conn = await account("META");
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    for (const target of [
      { boardId: null, media: [photo()], links: ["https://elsewhere.example/x.jpg"] },
      { boardId: null, imageUrl: "https://elsewhere.example/y.jpg" },
      { boardId: null, media: [photo(), `${ws}/${brand}/other.jpg`] },
      { boardId: null, media: [photo(), photo()] },
    ]) {
      const itemId = await approvedPost("FACEBOOK_POST", [photo()]);
      const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, mediaKeys: [photo()] });
      await prisma.publicationAttempt.update({ where: { id: a.id }, data: { target } });
      await executePublication({ attemptId: a.id });
      expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^This post's pictures aren't the approved draft's/) });
      expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("APPROVED");
    }
    // A video link booked on a post that isn't a reel: stopped with the video's own message.
    const itemId = await approvedPost("FACEBOOK_POST", [photo()]);
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, mediaKeys: [photo()] });
    await prisma.publicationAttempt.update({ where: { id: a.id }, data: { target: { boardId: null, media: [photo()], videoUrl: "https://elsewhere.example/v.mp4" } } });
    await executePublication({ attemptId: a.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^This post's video isn't the approved draft's/) });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a post that isn't a Reel refuses a video link, and each picture goes once", async () => {
    const conn = await account("META");
    const itemId = await approvedPost("FACEBOOK_POST", [photo()]);
    await expect(schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, mediaKeys: [photo()], videoUrl: "https://elsewhere.example/v.mp4" })).rejects.toMatchObject({ status: 400 });
    await expect(schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, mediaKeys: [photo(), photo()] })).rejects.toMatchObject({ status: 400 });
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: itemId } })).toBe(0);
  });

  describe("an Instagram story", () => {
    async function scheduledStory() {
      const conn = await account("INSTAGRAM");
      const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Oak story", channel: "INSTAGRAM_STORY", status: "SCHEDULED" } });
      const frames = [1, 2, 3].map((n) => ({ renderedKey: `${ws}/${brand}/f${n}.jpg` }));
      const version = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: userId, body: { frames } } });
      const hash = packageHash(item, version);
      await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId, packageHash: hash } });
      const a = await prisma.publicationAttempt.create({
        data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, packageHash: hash, connectionId: conn, provider: "INSTAGRAM", target: { story: true, frames: 3, progress: [] }, runAt: new Date(), createdByUserId: userId, status: "SCHEDULED" },
      });
      return { conn, a };
    }
    const graph = (limit: Response | (() => Response), rest: () => Response) =>
      vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).includes("content_publishing_limit") ? (typeof limit === "function" ? limit() : limit) : rest())));
    const refused = (message: string) => () => new Response(JSON.stringify({ error: { message, type: "OAuthException", code: 200 } }), { status: 400 });

    it("Meta's app refusal while reading the daily limit marks the account, in plain words", async () => {
      const { conn, a } = await scheduledStory();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      graph(refused("(#200) Cannot call API for app 1234567 on behalf of user 7654321"), refused("unused"));
      await executePublication({ attemptId: a.id });
      const done = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
      expect(done).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^Instagram needs reconnecting/) });
      expect(done.target).toMatchObject({ errorCode: "connection.reconnect" });
      expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ERROR");
    });

    it("the same refusal on a frame's container is the same reconnect", async () => {
      const { conn, a } = await scheduledStory();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      graph(() => new Response(JSON.stringify({ data: [{ config: { quota_total: 100, quota_duration: 86400 }, quota_usage: 0 }] })), refused("(#200) Cannot call API for app 1234567 on behalf of user 7654321"));
      await executePublication({ attemptId: a.id });
      const done = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
      expect(done).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^Instagram needs reconnecting/) });
      expect(done.error).not.toMatch(/1234567/);
      expect(done.target).toMatchObject({ errorCode: "connection.reconnect" });
      expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ERROR");
    });

    it("a non-business account's refusal keeps its own answer, even with an OAuth code", async () => {
      const { conn, a } = await scheduledStory();
      graph(refused("This endpoint is only for professional accounts"), refused("unused"));
      await executePublication({ attemptId: a.id });
      const done = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
      expect(done.target).toMatchObject({ errorCode: "story.businessOnly" });
      expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ACTIVE");
    });
  });

  it("Meta's \"App not active\" fails the post in plain words and leaves the account connected", async () => {
    const conn = await account("META");
    const itemId = await approvedPost("FACEBOOK_POST");
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    answer(400, { error: { message: "App not active: This app is not currently accessible (app 1234567)", type: "OAuthException", code: 190 } });
    await executePublication({ attemptId: a.id });
    const done = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
    expect(done).toMatchObject({ status: "FAILED", error: "Meta has paused our app. Posts to Facebook can't go out until it's active again — nothing to reconnect." });
    expect(done.target).toMatchObject({ errorCode: "meta.appInactive" });
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ACTIVE");
  });

  it("any other Meta refusal keeps Meta's wording with its ids and links masked on the post; the account keeps only the cause", async () => {
    const conn = await account("META");
    const itemId = await approvedPost("FACEBOOK_POST");
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    answer(400, { error: { message: "Invalid OAuth access token for page 1234567, see https://developers.facebook.com/x", type: "OAuthException", code: 2500 } });
    await executePublication({ attemptId: a.id });
    const done = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
    expect(done.error).toBe("400 Invalid OAuth access token for page …, see …");
    const c = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } });
    // An old-style token refusal still marks the account, with the cause and nothing of Meta's text.
    expect(c).toMatchObject({ status: "ERROR", problem: "meta-access-ended", lastError: "Meta no longer accepts this login." });
    expect(warn.mock.calls.flat().join(" ")).toMatch(/page 1234567/);
    expect(JSON.stringify(await releaseState(scope(), itemId, ALL, userId))).not.toMatch(/1234567/);
  });

  it("any other refusal keeps the platform's text and no code", async () => {
    const conn = await account("META");
    const itemId = await approvedPost("FACEBOOK_POST");
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn });
    answer(400, { error: { message: "(#100) Invalid parameter", type: "OAuthException", code: 100 } });
    await executePublication({ attemptId: a.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "FAILED", error: "400 (#100) Invalid parameter" });
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ACTIVE");
    expect((await releaseState(scope(), itemId, ALL, userId)).attempts[0]).toMatchObject({ code: null });
  });
});

describe("a draft that names no pictures (an older one)", () => {
  it("posts no pasted link: nobody approved that picture", async () => {
    const conn = await account("INSTAGRAM");
    const itemId = await approvedPost("INSTAGRAM_POST");
    await expect(schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, imageLinks: ["https://x.example/a.jpg"] })).rejects.toThrow("Post the photos on the approved draft, or edit the post first");
    await expect(schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, imageUrl: "https://x.example/a.jpg" })).rejects.toThrow("Post the photos on the approved draft, or edit the post first");
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: itemId } })).toBe(0);
  });
  it("posts no upload either", async () => {
    const conn = await account("INSTAGRAM");
    const itemId = await approvedPost("INSTAGRAM_POST");
    // The approved draft has no picture, so that is what is said; the sent one never goes out.
    await expect(schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, mediaKeys: [photo()] })).rejects.toThrow("This channel needs an image");
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: itemId } })).toBe(0);
  });
});

