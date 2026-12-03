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
async function approvedPost(channel: ContentChannel) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Oak", channel, status: "APPROVED" } });
  const version = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: userId, body: { hook: "", caption: "Oak table.", hashtags: [], pinTitle: "Oak" } } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId, packageHash: packageHash(item, version) } });
  return item.id;
}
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
    expect(c.status).toBe("ERROR");
    expect(c.lastError).not.toMatch(/1234567|7654321/);
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("APPROVED");
    // The platform's words, ids and all, are in the server log only.
    expect(warn.mock.calls.flat().join(" ")).toMatch(/Cannot call API for app 1234567/);
    warn.mockRestore();

    const state = await releaseState(scope(), itemId, ALL, userId);
    expect(state.attempts[0]).toMatchObject({ code: "connection.reconnect", error: done.error });
    expect(JSON.stringify(state)).not.toMatch(/1234567|7654321/);
  });

  it("Threads' expired token (190) is the same reconnect", async () => {
    const conn = await account("THREADS");
    const itemId = await approvedPost("THREADS_POST");
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    answer(400, { error: { message: "Error validating access token: Session has expired", type: "OAuthException", code: 190 } });
    await executePublication({ attemptId: a.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^Threads needs reconnecting/) });
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ERROR");
  });

  it("Pinterest's Trial access refusal says so and leaves the account connected", async () => {
    const conn = await account("PINTEREST");
    const itemId = await approvedPost("PINTEREST_PIN");
    const a = await schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, boardId: "b1", boardName: "Oak", imageLinks: ["https://x.example/a.jpg"] });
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
