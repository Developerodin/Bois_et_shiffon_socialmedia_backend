import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import { prisma } from "@/server/db/prisma";
import { GET, PUT } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/posting-slots/route";

/** The brand's preferred posting days and time: read with brand.read, set with context.edit or commercial.manage. */
let ws: string;
let brand: string;
const users = { editor: "", reader: "" };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-slots" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  const editor = await prisma.role.create({ data: { workspaceId: ws, slug: "editor", name: "editor", permissions: ["brand.read", "commercial.manage"] } });
  const reader = await prisma.role.create({ data: { workspaceId: ws, slug: "reader", name: "reader", permissions: ["brand.read"] } });
  for (const [k, role] of [["editor", editor], ["reader", reader]] as const) {
    users[k] = (await prisma.user.create({ data: { email: `${k}@slots.test`, name: k } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: users[k], roleId: role.id } });
  }
});
beforeEach(() => {
  who.userId = users.editor;
});

const url = () => `http://x/api/v1/workspaces/${ws}/brands/${brand}/posting-slots`;
const params = () => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const put = (body: unknown) => PUT(new Request(url(), { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), params());

describe("posting-slots route", () => {
  it("is null until set, then stores the days sorted with an audit row, and clears", async () => {
    expect(await (await GET(new Request(url()), params())).json()).toEqual({ postingSlots: null });
    const res = await put({ postingSlots: { days: [4, 2, 4], time: "18:30" } });
    expect(res.status).toBe(200);
    expect(await (await GET(new Request(url()), params())).json()).toEqual({ postingSlots: { days: [2, 4], time: "18:30" } });
    expect(await prisma.auditEvent.count({ where: { brandId: brand, action: "brand.posting_slots_set" } })).toBe(1);
    // The same value again writes nothing.
    await put({ postingSlots: { days: [2, 4], time: "18:30" } });
    expect(await prisma.auditEvent.count({ where: { brandId: brand, action: "brand.posting_slots_set" } })).toBe(1);
    expect((await put({ postingSlots: null })).status).toBe(200);
    expect(await (await GET(new Request(url()), params())).json()).toEqual({ postingSlots: null });
  });

  it("refuses a bad value and a role without context.edit or commercial.manage", async () => {
    expect((await put({ postingSlots: { days: [], time: "18:30" } })).status).toBe(400);
    expect((await put({ postingSlots: { days: [1], time: "25:00" } })).status).toBe(400);
    expect((await put({ days: [1], time: "09:00" })).status).toBe(400);
    who.userId = users.reader;
    expect((await GET(new Request(url()), params())).status).toBe(200);
    expect((await put({ postingSlots: { days: [1], time: "09:00" } })).status).toBe(403);
  });
});
