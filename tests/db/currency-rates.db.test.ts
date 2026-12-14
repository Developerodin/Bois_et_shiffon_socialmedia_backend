import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import { prisma } from "@/server/db/prisma";
import { GET, POST } from "@/app/api/v1/admin/rates/route";
import { rateProblem, setCurrencyRate } from "@/server/data/currency-rates";

/** Admin → Currency rates (owner 2026-12-14): platform admins only (others get the admin routes' 404), audited, checked. */
let admin: string;
let member: string;
const get = () => GET(new Request("http://x/api/v1/admin/rates"));
const post = (body: unknown) => POST(new Request("http://x/api/v1/admin/rates", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));

beforeAll(async () => {
  admin = (await prisma.user.create({ data: { email: "rates-admin@example.com", isPlatformAdmin: true } })).id;
  member = (await prisma.user.create({ data: { email: "rates-member@example.com" } })).id;
  const ws = await prisma.workspace.create({ data: { name: "W", slug: "w-rates" } });
  await prisma.brand.create({ data: { id: "rt-a", workspaceId: ws.id, slug: "rt-a", displayName: "rt-a" } });
  await prisma.dataSource.create({ data: { workspaceId: ws.id, brandId: "rt-a", kind: "GOOGLE_ADS", externalId: "1234567890", settings: { currency: "USD" } } });
});
beforeEach(async () => {
  who.userId = admin;
  await prisma.currencyRate.deleteMany();
  await prisma.auditEvent.deleteMany();
});

describe("admin rates routes", () => {
  it("a signed-in non-admin gets 404 on both, and nothing is written; no session is 401", async () => {
    who.userId = member;
    expect((await get()).status).toBe(404);
    expect((await post({ currency: "INR", perEur: "98", effectiveFrom: "2026-12-01" })).status).toBe(404);
    expect(await prisma.currencyRate.count()).toBe(0);
    who.userId = null;
    expect((await get()).status).toBe(401);
  });

  it("lists INR always and every ad account's currency, each with its history newest first", async () => {
    await prisma.currencyRate.create({ data: { currency: "INR", perEur: "98", effectiveFrom: new Date("2000-01-01") } });
    expect((await post({ currency: "INR", perEur: "99.5", effectiveFrom: "2026-12-01" })).status).toBe(200);
    const body = await (await get()).json();
    expect(body.currencies).toEqual([
      { currency: "INR", inUse: false, history: [
        { perEur: "99.5", effectiveFrom: "2026-12-01", setBy: "rates-admin@example.com", createdAt: expect.any(String) },
        { perEur: "98", effectiveFrom: "2000-01-01", setBy: null, createdAt: expect.any(String) },
      ] },
      { currency: "USD", inUse: true, history: [] },
    ]);
  });

  it("audits each change with what it was; the same day again corrects that row", async () => {
    await post({ currency: "INR", perEur: "98", effectiveFrom: "2026-12-01" });
    await post({ currency: "INR", perEur: "97", effectiveFrom: "2026-12-01" });
    expect(await prisma.currencyRate.count()).toBe(1);
    const events = await prisma.auditEvent.findMany({ where: { action: "platform.currency_rate_set" }, orderBy: { createdAt: "asc" } });
    expect(events.map((e) => [e.actorUserId, e.workspaceId, e.metadata])).toEqual([
      [admin, null, { currency: "INR", perEur: "98", effectiveFrom: "2026-12-01", previous: null }],
      [admin, null, { currency: "INR", perEur: "97", effectiveFrom: "2026-12-01", previous: "98" }],
    ]);
  });

  it("refuses a bad rate with 400 and writes nothing", async () => {
    for (const body of [{ currency: "EUR", perEur: "1", effectiveFrom: "2026-12-01" }, { currency: "INR", perEur: "-1", effectiveFrom: "2026-12-01" }, { currency: "INR", perEur: "98", effectiveFrom: "2026-02-30" }]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(await prisma.currencyRate.count()).toBe(0);
    expect(await prisma.auditEvent.count()).toBe(0);
  });
});

describe("setCurrencyRate", () => {
  it("two admins saving the same currency and day at once: one row, and each audit names the value it replaced", async () => {
    for (let round = 0; round < 5; round++) {
      await prisma.currencyRate.deleteMany();
      await prisma.auditEvent.deleteMany();
      await Promise.all(["90", "91", "92"].map((perEur) => setCurrencyRate(admin, { currency: "GBP", perEur, effectiveFrom: "2026-12-01" })));
      const events = (await prisma.auditEvent.findMany({ orderBy: { createdAt: "asc" } })).map((e) => e.metadata as { perEur: string; previous: string | null });
      expect(await prisma.currencyRate.count()).toBe(1);
      // Serialised: exactly one saw no row, and each later one saw the value saved just before it.
      expect(events.filter((e) => e.previous === null)).toHaveLength(1);
      expect(new Set(events.map((e) => e.previous)).size).toBe(3);
    }
  });
});

describe("rateProblem", () => {
  const ok = { currency: "INR", perEur: "98", effectiveFrom: "2026-12-14" };
  it.each([
    [{ ...ok }, null],
    [{ ...ok, currency: "inr" }, "currency"],
    [{ ...ok, currency: "EUR" }, "currency"],
    [{ ...ok, perEur: "0" }, "perEur"],
    [{ ...ok, perEur: "0.00009" }, "perEur"],
    [{ ...ok, perEur: "1000001" }, "perEur"],
    [{ ...ok, perEur: "1.1234567" }, "perEur"],
    [{ ...ok, perEur: 98 }, "perEur"],
    [{ ...ok, perEur: "1e3" }, "perEur"],
    [{ ...ok, effectiveFrom: "1999-12-31" }, "effectiveFrom"],
    [{ ...ok, effectiveFrom: "2027-12-16" }, "effectiveFrom"],
    [{ ...ok, effectiveFrom: "14/12/2026" }, "effectiveFrom"],
  ])("%o → %s", (body, field) => {
    const p = rateProblem(body, "2026-12-14");
    if (field === null) expect(p).toBeNull();
    else expect(p).toMatch(new RegExp(`^The ${{ currency: "currency", perEur: "rate", effectiveFrom: "day" }[field]} `));
  });
});
