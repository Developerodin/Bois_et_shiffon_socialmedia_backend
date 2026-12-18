import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
// Pinterest is stubbed: each account's token is its own name, and "broken" refuses.
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async (c: { externalAccountId: string }) => c.externalAccountId) }));
vi.mock("@/server/integrations/publishers", async (orig) => ({
  ...(await orig<object>()),
  pinterestBoards: vi.fn(async (token: string) => {
    if (token === "broken") throw new Error("401 Pinterest's own words");
    return [{ id: `${token}-1`, name: "Tables" }];
  }),
}));

import { prisma } from "@/server/db/prisma";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/pinterest-boards/route";
import { releaseState } from "@/server/services/publishing";

/** The boards New post offers before a pin exists. */
let ws: string;
let brand: string;
let empty: string;
const users: Record<string, string> = {};
const ids: Record<string, string> = {};
const boards = async (brandId = brand) => {
  const res = await GET(new Request("http://x"), { params: Promise.resolve({ workspaceId: ws, brandId }) });
  return { status: res.status, body: (await res.json()) as { accounts?: unknown[] } };
};

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-pin-boards" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  empty = (await prisma.brand.create({ data: { workspaceId: ws, slug: "e", displayName: "E" } })).id;
  for (const [slug, permissions] of [["creator", ["brand.read", "content.create"]], ["reader", ["brand.read"]]] as const) {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions: [...permissions] } });
    users[slug] = (await prisma.user.create({ data: { email: `${slug}@pin-boards.test` } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: users[slug]!, roleId: role.id } });
  }
  who.userId = users.creator!;
  const at = Date.now();
  for (const [n, [name, provider, status]] of ([["oak", "PINTEREST", "ACTIVE"], ["broken", "PINTEREST", "ACTIVE"], ["gone", "PINTEREST", "ERROR"], ["meta", "META", "ACTIVE"]] as const).entries()) {
    ids[name] = (await prisma.integrationConnection.create({ data: { workspaceId: ws, brandId: brand, provider, status, externalAccountId: name, displayName: name, scopes: [], connectedByUserId: users.creator!, credentialKeyVersion: 1, createdAt: new Date(at + n) } })).id;
  }
});

describe("GET content/pinterest-boards", () => {
  it("lists each working account's boards, null for one that fails, without Pinterest's words", async () => {
    const { status, body } = await boards();
    expect(status).toBe(200);
    expect(body).toEqual({ accounts: [{ id: ids.oak, name: "oak", boards: [{ id: "oak-1", name: "Tables" }] }, { id: ids.broken, name: "broken", boards: null }] });
  });
  it("is empty for a business with none connected, never another one's", async () => {
    expect(await boards(empty)).toEqual({ status: 200, body: { accounts: [] } });
  });
  it("needs content.create, in a workspace the person belongs to", async () => {
    who.userId = users.reader!;
    expect((await boards()).status).toBe(403);
    who.userId = (await prisma.user.create({ data: { email: "stranger@pin-boards.test" } })).id;
    expect((await boards()).status).toBe(403);
    who.userId = users.creator!;
  });
  it("stops at 60 an hour per person", async () => {
    await prisma.rateLimitBucket.updateMany({ where: { key: `pin-boards:${brand}:${users.creator}` }, data: { count: 60 } });
    expect((await boards()).status).toBe(429);
  });
});

describe("the approver's summary line for a pin", () => {
  it("with several accounts names the pin's own only when no planned board decides", async () => {
    const pin = async (connectionId: string | null, board: string | null) => {
      const { id } = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Pin", channel: "PINTEREST_PIN", status: "AWAITING_APPROVAL", connectionId, plannedBoardId: board, plannedBoardName: board && "Outdoor", brief: {} } });
      return ((await releaseState({ workspaceId: ws, brandId: brand }, id, new Set(["content.approve"]), who.userId)) as { goesOut: unknown }).goesOut;
    };
    expect(await pin(null, null)).toEqual({ channel: "Pinterest", account: null });
    expect(await pin(ids.oak!, "broken-1")).toEqual({ channel: "Pinterest", account: null });
    expect(await pin(ids.broken!, null)).toEqual({ channel: "Pinterest", account: "broken" });
  });
});
