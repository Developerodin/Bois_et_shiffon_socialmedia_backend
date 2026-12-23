import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ authorize: vi.fn() }));
vi.mock("@/server/db/prisma", async () => ({ prisma: (await import("./stubs/stepped-db")).db.prisma }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));

import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/data-sources/route";
import { AccessDeniedError } from "@/server/auth/errors";
import { db } from "./stubs/stepped-db";

/** GET data-sources: which reads wait for which. The Overview, Ads and Meta tab wait for this answer. */
const ALL = ["brand.read", "ads.read", "analytics.read", "crm.read"];
const as = (perms: string[]) => m.authorize.mockResolvedValue({ workspaceId: "w1", brandId: "b1", userId: "u1", perms: new Set(perms) });
const get = () => db.steps(() => GET(new Request("http://x/api"), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) }));
const row = (id: string, kind: string, connectionId: string | null = null) =>
  ({ id, kind, brandId: "b1", externalId: `x-${id}`, connectionId, label: null, status: "ACTIVE", settings: null, syncedThrough: new Date("2026-12-01T00:00:00Z"), lastResult: null });
const FIRST = ["brandProfile.findFirst", "dataSource.findMany", "integrationConnection.findMany", "job.findMany"];

beforeEach(() => {
  as(ALL);
  db.answers["brandProfile.findFirst"] = () => ({ timeZone: "Europe/Paris" });
  db.answers["dataSource.findMany"] = () => [row("s1", "META_ADS", "c1"), row("s2", "SHOPIFY_ORDERS", "c2")];
  db.answers["job.findMany"] = () => [{ status: "RUNNING", runAt: new Date(), payload: { dataSourceId: "s2" }, idempotencyKey: null }];
  db.answers["integrationConnection.findMany"] = () => [{ id: "c1" }, { id: "c9" }];
  db.answers["searchDay.findFirst"] = () => ({ day: new Date("2026-11-30T00:00:00Z") });
});

describe("GET data-sources, reads together", () => {
  it("reads the sources, their runs, the revoked connections and the zone at once", async () => {
    const { steps, out } = await get();
    expect(steps).toEqual([FIRST]);
    const { sources, timeZone } = await out.json();
    expect(timeZone).toBe("Europe/Paris");
    expect(sources[0]).toMatchObject({ id: "s1", disconnected: true, sync: null });
    expect(sources[1]).toMatchObject({ id: "s2", sync: { state: "running" } });
    expect(sources[1]).not.toHaveProperty("disconnected");
  });

  it("only this brand's revoked connections are asked for", async () => {
    const asked = vi.fn(() => []);
    db.answers["integrationConnection.findMany"] = asked;
    await get();
    expect(asked).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ workspaceId: "w1", brandId: "b1", status: "REVOKED" }) }));
  });

  it("the last reported search day needs its site, so it is a second step, and only with a site on", async () => {
    db.answers["dataSource.findMany"] = () => [row("s3", "SEARCH_CONSOLE")];
    const { steps, out } = await get();
    expect(steps).toEqual([FIRST, ["searchDay.findFirst"]]);
    expect((await out.json()).sources[0]).toMatchObject({ reportedThrough: "2026-11-30" });
  });

  it("someone who may see no source gets the zone alone; a refused person reads nothing", async () => {
    as(["brand.read"]);
    const none = await get();
    expect(none.steps).toEqual([["brandProfile.findFirst"]]);
    expect((await none.out.json()).sources).toEqual([]);
    m.authorize.mockRejectedValue(new AccessDeniedError("no"));
    const refused = await get();
    expect([refused.out.status, refused.steps]).toEqual([403, []]);
  });
});
