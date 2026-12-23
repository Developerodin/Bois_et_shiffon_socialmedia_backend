import { beforeAll, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ workspaceId: "", brandId: "ps-a" }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: vi.fn(async () => ({ userId: "u1", ...auth, perms: new Set(["brand.read"]) })) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));

import { prisma } from "@/server/db/prisma";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/products/route";

/** GET products?status=1: total is the brand's own products, live or archived as asked, the number the list holds. */
const get = async (qs: string) => (await GET(new Request(`http://x?${qs}`), { params: Promise.resolve({ workspaceId: "w", brandId: "b" }) })).json();

beforeAll(async () => {
  auth.workspaceId = (await prisma.workspace.create({ data: { name: "W", slug: "w-products-status" } })).id;
  const make = async (brandId: string, live: number, archived: number) => {
    await prisma.brand.create({ data: { id: brandId, workspaceId: auth.workspaceId, slug: brandId, displayName: brandId } });
    await prisma.product.createMany({
      data: Array.from({ length: live + archived }, (_, i) => ({ workspaceId: auth.workspaceId, brandId, source: "MANUAL" as const, title: `P${i}`, archivedAt: i < live ? null : new Date() })),
    });
  };
  await make("ps-a", 3, 2);
  await make("ps-b", 5, 4);
});

it("total: this brand's live products, or its archived ones with archived=1, as many as the list has", async () => {
  expect((await get("status=1")).total).toBe(3);
  expect((await get("status=1&archived=1")).total).toBe(2);
  expect((await get("")).products).toHaveLength(3);
  expect((await get("archived=1")).products).toHaveLength(2);
});
