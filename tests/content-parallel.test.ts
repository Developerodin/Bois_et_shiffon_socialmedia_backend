import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ authorize: vi.fn() }));
vi.mock("@/server/db/prisma", async () => ({ prisma: (await import("./stubs/stepped-db")).db.prisma }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));

import { GET as list } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { GET as summary } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/summary/route";
import { AccessDeniedError } from "@/server/auth/errors";
import { db } from "./stubs/stepped-db";

/** GET content/summary and GET content: which reads wait for which. */
const run = (get: typeof list) => db.steps(() => get(new Request("http://x/api"), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) }));
const at = new Date();
beforeEach(() => {
  for (const k of Object.keys(db.answers)) delete db.answers[k];
  m.authorize.mockResolvedValue({ workspaceId: "w1", brandId: "b1", userId: "u1", perms: new Set(["brand.read"]) });
});
afterEach(() => vi.unstubAllEnvs());

describe("GET content/summary, reads together", () => {
  const post = (channel: string, connectionId: string | null = null) => ({ id: `${channel}-${connectionId}`, workspaceId: "w1", brandId: "b1", channel, connectionId, title: "P", status: "APPROVED", scheduledFor: at });

  it("one step, with the connections and the X permission read once", async () => {
    vi.stubEnv("X_ENABLED", "true");
    vi.stubEnv("LINKEDIN_ENABLED", "true");
    db.answers["contentItem.findMany"] = () => [post("INSTAGRAM_POST", "c1"), post("PINTEREST_PIN"), post("PINTEREST_PIN", "gone"), post("X_POST", "x1")];
    db.answers["integrationConnection.findMany"] = () => [{ id: "c1", provider: "INSTAGRAM", status: "ACTIVE" }, { id: "x1", provider: "X", status: "ACTIVE" }];
    const { steps, out } = await run(summary);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.filter((r) => r === "integrationConnection.findMany")).toHaveLength(1);
    expect(steps[0]!.filter((r) => r === "workspace.findMany").length).toBeLessThanOrEqual(1);
    const of = Object.fromEntries((await out.json()).channels.map((c: { channel: string }) => [c.channel, c]));
    expect(of.INSTAGRAM_POST).toMatchObject({ disconnected: 0, byHand: false });
    expect(of.PINTEREST_PIN).toMatchObject({ disconnected: 2, byHand: false });
    // The workspace isn't allowed X: its account counts as none, so its posts are by hand and never disconnected.
    expect(of.X_POST).toMatchObject({ disconnected: 0, byHand: true });
  });

  it("a refused person reads nothing", async () => {
    m.authorize.mockRejectedValue(new AccessDeniedError("no"));
    for (const get of [summary, list]) {
      const { steps, out } = await run(get);
      expect([out.status, steps]).toEqual([403, []]);
    }
  });
});

describe("GET content, reads together", () => {
  const draft = (id: string, createdBy: string, overall = "BLOCKER") => ({
    id, workspaceId: "w1", brandId: "b1", channel: "INSTAGRAM_POST", studio: false, status: "DRAFT_REVIEW", title: id, productIds: ["p1"], scheduledFor: null, createdAt: at, updatedAt: at,
    opportunity: null, campaign: null, owner: null, decisions: [], publications: [],
    versions: [{ id: `v-${id}`, version: 3, createdBy, createdAt: at, body: { caption: id }, checks: [{ id: `q-${id}`, overall, results: [], createdAt: at }] }],
  });
  /** Three agent versions, each blocked: out of automatic rewrites. */
  const history = (id: string) => [1, 2, 3].map((version) => ({ id: `v${version}-${id}`, contentItemId: id, version, createdBy: "agent", body: { caption: "other" }, checks: [{ overall: "BLOCKER" }] }));

  it("who wrote the drafts, the rewrites and the product names in one step after the posts", async () => {
    db.answers["contentItem.findMany"] = ({ take, where }: { take: number; where: { NOT?: unknown } }) => (where.NOT || !take ? [] : [draft("agents", "agent"), draft("persons", "u9"), draft("fine", "agent", "PASS")]);
    db.answers["contentVersion.findMany"] = ({ where }: { where: { contentItemId: { in: string[] } } }) => where.contentItemId.in.flatMap(history);
    db.answers["product.findMany"] = () => [{ id: "p1", title: "Oak" }];
    const { steps, out } = await run(list);
    expect(steps).toHaveLength(2);
    expect(steps[1]).toEqual(["approvalDecision.findMany", "auditEvent.findMany", "contentVersion.findMany", "contentVersion.findMany", "product.findMany"]);
    const of = Object.fromEntries((await out.json()).items.map((i: { id: string }) => [i.id, i]));
    expect(of.agents).toMatchObject({ status: "DRAFT_REVIEW", needsAttention: true, products: [{ id: "p1", name: "Oak" }], latest: { checkOptional: false } });
    // A person's draft waits for approval and never needs attention, blocked and rewritten or not.
    expect(of.persons).toMatchObject({ status: "AWAITING_APPROVAL", needsAttention: false, latest: { checkOptional: true } });
    expect(of.fine).toMatchObject({ needsAttention: false });
  });
});
