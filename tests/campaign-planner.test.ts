import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  opportunity: { findMany: vi.fn(), updateMany: vi.fn() },
  contentWorkflow: { findMany: vi.fn(async () => []), findFirst: vi.fn(), updateMany: vi.fn() },
  contentItem: { findMany: vi.fn(), create: vi.fn(), count: vi.fn(async () => 1), updateMany: vi.fn(async () => ({ count: 0 })) },
  brandProfile: { findFirst: vi.fn(async () => null) },
  // A planned slot starts the post's date history (recordDateChange).
  auditEvent: { create: vi.fn(async () => ({ id: "audit" })) },
  learningNote: { findMany: vi.fn(async () => []) },
  $executeRaw: vi.fn(async () => 0),
  $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
}));
const planning = vi.hoisted(() => vi.fn());

vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/agents/engine", () => ({ startAgentRun: vi.fn(async () => null), NothingToDoError: class extends Error {} }));
vi.mock("@/server/services/context-docs", () => ({ listContextDocs: vi.fn(async () => []) }));
vi.mock("@/server/catalog/campaigns", () => ({
  campaignsForPlanning: planning,
  campaignsById: vi.fn(async (_db: unknown, _s: unknown, ids: string[]) => ({ campaigns: new Map(((await planning()).campaigns as { id: string }[]).filter((c) => ids.includes(c.id)).map((c) => [c.id, c])) })),
}));
vi.mock("@/server/catalog/linked", () => ({
  linkedProducts: vi.fn(async (_db: unknown, _s: unknown, ids: string[]) => ids.map((id) => ({ id, row: null, group: [], name: `Product ${id}`, state: "in" }))),
}));

import { plannerAgent } from "@/server/agents/definitions/planner";
import { startAgentRun } from "@/server/agents/engine";

const NOW = new Date("2026-11-05T10:00:00Z"); // a Thursday
const H = 3_600_000;
const campaign = (over: object = {}) => ({
  id: "c1", name: "Black Friday", startsAt: new Date("2026-11-27T07:00:00Z"), endsAt: new Date("2026-11-30T19:00:00Z"),
  productIds: ["p1"], categories: [], offer: "-20 % sur tout", discountPercent: 20, code: null, archivedAt: null, ...over,
});
type Post = { opportunityId: string; campaignId: string; title: string; channel: string; pillar: string; angle: string };
const post = (over: Partial<Post> = {}): Post => ({ opportunityId: "", campaignId: "c1", title: "t", channel: "INSTAGRAM_POST", pillar: "p", angle: "a", ...over });
let ai = vi.fn(async (input: { mock: unknown; prompt?: string }) => input.mock);
const ctx = () => ({ runId: "r1", brand: { workspaceId: "w1", brandId: "b1", displayName: "Brand" }, log: vi.fn(), ai: { generateObject: ai } }) as never;
/** contentItem.findMany answers by query: campaign counts, the calendar's taken days, the ideas already planned. */
let counted: { campaignId: string }[] = [];
let existing: { channel: string; scheduledFor: Date }[] = [];
let done: { opportunityId: string; workflowId?: string; channel?: string; connectionId?: string | null }[] = [];
/** A workflow's own posts from an earlier attempt. */
let earlier: { channel: string; connectionId: string | null; opportunityId: string | null }[] = [];
const created = () => db.contentItem.create.mock.calls.map((c) => c[0].data as { campaignId: string | null; opportunityId: string | null; scheduledFor: Date | null; channel: string });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  counted = [];
  existing = [];
  done = [];
  earlier = [];
  ai = vi.fn(async (input: { mock: unknown; prompt?: string }) => input.mock);
  db.opportunity.findMany.mockResolvedValue([]);
  db.contentItem.create.mockImplementation(async ({ data }) => ({ id: `i${db.contentItem.create.mock.calls.length}`, ...data }));
  db.contentItem.findMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
    where.workflowId ? earlier : where.campaignId ? counted : where.opportunityId ? done : existing,
  );
  planning.mockResolvedValue({ campaigns: [campaign()], timeZone: "Europe/Paris" });
  db.brandProfile.findFirst.mockResolvedValue({ timeZone: "Europe/Paris" } as never);
});
afterEach(() => vi.useRealTimers());

describe("Planner and campaigns", () => {
  it("plans a campaign needing posts inside its window with no ideas shortlisted, from tomorrow to 30 days", async () => {
    await plannerAgent.run(ctx(), {});
    expect(planning).toHaveBeenCalledWith(db, { workspaceId: "w1", brandId: "b1" }, new Date(NOW.getTime() + 24 * H), new Date(NOW.getTime() + 30 * 24 * H));
    const posts = created();
    expect(posts).toHaveLength(2);
    for (const p of posts) {
      expect(p.campaignId).toBe("c1");
      expect(p.opportunityId).toBeNull();
      expect(p.scheduledFor!.getTime()).toBeGreaterThanOrEqual(campaign().startsAt.getTime());
      expect(p.scheduledFor!.getTime()).toBeLessThan(campaign().endsAt.getTime());
    }
    expect(posts[0]!.scheduledFor!.toISOString()).toBe("2026-11-27T08:00:00.000Z"); // a Friday 09:00 Paris, any weekday inside a window
    const prompt = String(ai.mock.calls[0]![0].prompt);
    expect(prompt).toContain('"name":"Black Friday","starts":"2026-11-27 08:00","ends":"2026-11-30 20:00","products":["Product p1"]');
    expect(prompt).toContain('"posts":2');
    expect(db.opportunity.updateMany).not.toHaveBeenCalled();
  });

  it("counts only live posts dated from now to the 30-day end", async () => {
    await plannerAgent.run(ctx(), {});
    const where = db.contentItem.findMany.mock.calls.find((c) => c[0].where.campaignId)![0].where;
    // The dated ones in the window and the undated ones (kept with no free slot), on every run.
    expect(where.OR).toEqual([{ scheduledFor: { gte: NOW, lt: new Date(NOW.getTime() + 30 * 24 * H) } }, { scheduledFor: null }]);
    expect(where.status).toEqual({ notIn: ["CANCELLED", "REJECTED"] });
  });

  it("keeps 2 of 4 posts the model returns for a campaign that needs 2", async () => {
    ai = vi.fn(async () => ({ posts: [post(), post({ channel: "FACEBOOK_POST" }), post({ channel: "PINTEREST_PIN" }), post({ channel: "THREADS_POST" })] }));
    await plannerAgent.run(ctx(), {});
    expect(created()).toHaveLength(2);
  });

  it("plans 1 for a campaign with 1 post coming, none for a priority with 2", async () => {
    planning.mockResolvedValue({ campaigns: [campaign(), campaign({ id: "c2", name: "Oak dining", endsAt: null, offer: null, discountPercent: null })], timeZone: "Europe/Paris" });
    counted = [{ campaignId: "c1" }, { campaignId: "c2" }, { campaignId: "c2" }];
    ai = vi.fn(async () => ({ posts: [post(), post({ channel: "FACEBOOK_POST" }), post({ campaignId: "c2" })] }));
    await plannerAgent.run(ctx(), {});
    expect(created().map((p) => p.campaignId)).toEqual(["c1"]);
  });

  it("drops an already planned idea even with a campaignId, and an invalid campaignId", async () => {
    db.opportunity.findMany.mockResolvedValue([{ id: "o1", title: "Idea", angle: "a", channels: [], timing: null }]);
    done = [{ opportunityId: "o1" }];
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1" }), post({ campaignId: "nope" }), post({ opportunityId: "invented" })] }));
    await plannerAgent.run(ctx(), {});
    expect(created()).toEqual([]);
  });

  it("keeps a plain run's campaign post with no free slot: undated, tied, warned, never dropped", async () => {
    const day = campaign({ startsAt: new Date("2026-11-29T13:00:00Z"), endsAt: new Date("2026-11-29T19:00:00Z") }); // a Sunday flash sale
    planning.mockResolvedValue({ campaigns: [day], timeZone: "Europe/Paris" });
    ai = vi.fn(async () => ({ posts: [post(), post(), post({ channel: "FACEBOOK_POST" })] }));
    const c = ctx();
    await plannerAgent.run(c, {});
    expect(created().map((p) => [p.channel, p.campaignId, p.scheduledFor?.toISOString() ?? null])).toEqual([
      ["INSTAGRAM_POST", "c1", "2026-11-29T13:00:00.000Z"],
      ["INSTAGRAM_POST", "c1", null], // no slot: kept, and it takes the campaign's second need (the Facebook one is over it)
    ]);
    expect((c as unknown as { log: { mock: { calls: unknown[][] } } }).log.mock.calls).toContainEqual(["WARN", "No free slot for Black Friday on instagram post: kept undated"]);
  });

  it("keeps an idea's campaign post with no free slot tied to the campaign, not unlinked", async () => {
    const day = campaign({ startsAt: new Date("2026-11-29T13:00:00Z"), endsAt: new Date("2026-11-29T19:00:00Z") });
    planning.mockResolvedValue({ campaigns: [day], timeZone: "Europe/Paris" });
    existing = [{ channel: "INSTAGRAM_POST", scheduledFor: new Date("2026-11-29T13:00:00Z") }];
    db.opportunity.findMany.mockResolvedValue([{ id: "o1", title: "Idea", angle: "a", channels: [], timing: null, productIds: [] }]);
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1" })] }));
    await plannerAgent.run(ctx(), {});
    expect(created().map((p) => [p.opportunityId, p.campaignId, p.scheduledFor])).toEqual([["o1", "c1", null]]);
  });

  it("dates a campaign's posts on one channel in the model's order: a fallback post lands after a preferred-day one", async () => {
    // Mon 23 to Fri 27 Nov, one preferred Wednesday: the first post takes it, the second falls back to any weekday.
    planning.mockResolvedValue({ campaigns: [campaign({ startsAt: new Date("2026-11-23T07:00:00Z"), endsAt: new Date("2026-11-27T19:00:00Z") })], timeZone: "Europe/Paris" });
    db.brandProfile.findFirst.mockResolvedValue({ timeZone: "Europe/Paris", postingSlots: { days: [3], time: "09:00" } } as never);
    ai = vi.fn(async () => ({ posts: [post(), post()] }));
    await plannerAgent.run(ctx(), {});
    expect(created().map((p) => p.scheduledFor!.toISOString())).toEqual(["2026-11-25T08:00:00.000Z", "2026-11-26T08:00:00.000Z"]);
  });

  it("keeps each channel's order on its own: one channel's later post doesn't hold another channel back", async () => {
    planning.mockResolvedValue({ campaigns: [campaign({ startsAt: new Date("2026-11-23T07:00:00Z"), endsAt: new Date("2026-11-27T19:00:00Z") })], timeZone: "Europe/Paris" });
    // Instagram's Monday to Wednesday are taken: its post goes on Thursday; Facebook's is still free on Monday.
    existing = ["23", "24", "25"].map((d) => ({ channel: "INSTAGRAM_POST", scheduledFor: new Date(`2026-11-${d}T08:00:00Z`) }));
    ai = vi.fn(async () => ({ posts: [post(), post({ channel: "FACEBOOK_POST" })] }));
    await plannerAgent.run(ctx(), {});
    expect(created().map((p) => [p.channel, p.scheduledFor!.toISOString()])).toEqual([
      ["INSTAGRAM_POST", "2026-11-26T08:00:00.000Z"],
      ["FACEBOOK_POST", "2026-11-23T08:00:00.000Z"],
    ]);
  });

  it("keeps a campaign workflow's post with no free slot after its channel's last one: undated, tied, warned", async () => {
    const day = campaign({ startsAt: new Date("2026-11-29T13:00:00Z"), endsAt: new Date("2026-11-29T19:00:00Z") }); // a Sunday flash sale
    planning.mockResolvedValue({ campaigns: [day], timeZone: "Europe/Paris" });
    db.contentWorkflow.findFirst.mockResolvedValue({ id: "wf1", status: "PLANNING", input: { targets: [{ channel: "INSTAGRAM_POST", connectionId: null }], productMode: "manual", productIds: [], campaignId: "c1" } });
    ai = vi.fn(async () => ({ posts: [post(), post()] }));
    const c = ctx();
    await plannerAgent.run(c, { workflowId: "wf1" });
    expect(created().map((p) => [p.campaignId, p.scheduledFor?.toISOString() ?? null])).toEqual([
      ["c1", "2026-11-29T13:00:00.000Z"],
      ["c1", null],
    ]);
    expect((c as unknown as { log: { mock: { calls: unknown[][] } } }).log.mock.calls).toContainEqual(["WARN", "No free slot for Black Friday on instagram post: kept undated"]);
  });

  it("never dates a standing priority's post past the plan's 30 days: the second one stays undated and tied", async () => {
    planning.mockResolvedValue({ campaigns: [campaign({ endsAt: null, offer: null, discountPercent: null, startsAt: new Date("2026-01-01T00:00:00Z") })], timeZone: "Europe/Paris" });
    // The window runs to 5 Dec; every Instagram day in it is taken but Fri 4 Dec, and the days after it are free.
    existing = Array.from({ length: 31 }, (_, n) => ({ channel: "INSTAGRAM_POST", scheduledFor: new Date(Date.UTC(2026, 10, 6 + n, 8)) }))
      .filter((e) => !e.scheduledFor.toISOString().startsWith("2026-12-04"));
    ai = vi.fn(async () => ({ posts: [post(), post()] }));
    await plannerAgent.run(ctx(), {});
    expect(created().map((p) => [p.campaignId, p.scheduledFor?.toISOString() ?? null])).toEqual([
      ["c1", "2026-12-04T08:00:00.000Z"],
      ["c1", null], // not 8 Dec
    ]);
  });

  it("puts a standing priority post on its channel's cadence day, and keeps it undated with no free slot", async () => {
    planning.mockResolvedValue({ campaigns: [campaign({ endsAt: null, offer: null, discountPercent: null, startsAt: new Date("2026-01-01T00:00:00Z") })], timeZone: "Europe/Paris" });
    ai = vi.fn(async () => ({ posts: [post({ channel: "INSTAGRAM_CAROUSEL" })] }));
    await plannerAgent.run(ctx(), {});
    expect(created()[0]!.scheduledFor!.toISOString()).toBe("2026-11-11T08:00:00.000Z"); // the first Wednesday from tomorrow, 09:00 Paris

    vi.clearAllMocks();
    db.contentItem.findMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where.campaignId ? [] : where.opportunityId ? [] : existing));
    existing = Array.from({ length: 6 }, (_, n) => ({ channel: "INSTAGRAM_CAROUSEL", scheduledFor: new Date(Date.UTC(2026, 10, 11 + 7 * n, 9)) }));
    await plannerAgent.run(ctx(), {});
    expect(created().map((p) => [p.campaignId, p.scheduledFor])).toEqual([["c1", null]]);
  });

  it("has nothing to do with no ideas and no campaign needs", async () => {
    counted = [{ campaignId: "c1" }, { campaignId: "c1" }];
    await expect(plannerAgent.run(ctx(), {})).rejects.toThrow("Shortlist an idea first");
    expect(ai).not.toHaveBeenCalled();
  });

  it.each([["a person", { userId: "u1" }], ["the monthly plan", {}]])("started by %s with nothing shortlisted: plans no idea nobody chose, only what campaigns need", async (_who, by) => {
    const run = () => ({ ...(ctx() as object), ...by }) as never;
    const recommended = [{ id: "o1", title: "Idea", angle: "a", channels: [], timing: null, productIds: [] }];
    db.opportunity.findMany.mockImplementation(async ({ where }: { where: { status: string } }) => (where.status === "NEW" ? recommended : []));
    planning.mockResolvedValue({ campaigns: [], timeZone: "Europe/Paris" });
    await expect(plannerAgent.run(run(), { chain: true })).rejects.toThrow("Shortlist an idea first");
    expect(ai).not.toHaveBeenCalled();
    expect(db.opportunity.updateMany).not.toHaveBeenCalled();
    expect(startAgentRun).not.toHaveBeenCalled();

    planning.mockResolvedValue({ campaigns: [campaign()], timeZone: "Europe/Paris" });
    await plannerAgent.run(run(), {});
    expect(created().map((p) => [p.opportunityId, p.campaignId])).toEqual([[null, "c1"], [null, "c1"]]);
  });

  it("never plans a Reel, even for an idea that suggests one or when the model returns one", async () => {
    db.opportunity.findMany.mockResolvedValue([{ id: "o1", title: "Idea", angle: "a", channels: ["INSTAGRAM_REEL"], timing: null, productIds: [] }]);
    ai = vi.fn(async (input: { mock: unknown; prompt?: string; schema?: { safeParse: (v: unknown) => { success: boolean } } }) => {
      expect(input.schema!.safeParse({ posts: [post({ channel: "INSTAGRAM_REEL" })] }).success).toBe(false);
      expect(input.schema!.safeParse({ posts: [post()] }).success).toBe(true);
      return input.mock;
    });
    await plannerAgent.run(ctx(), {});
    expect(created().length).toBeGreaterThan(0);
    expect(created().map((p) => p.channel)).not.toContain("INSTAGRAM_REEL");
  });

  it("offers LinkedIn and X only when PLANNER_HAND_CHANNELS=on", async () => {
    type Call = { system: string; promptVersion: string; schema: { safeParse: (v: unknown) => { success: boolean } } };
    const offered = (call: Call, channel: string) => call.schema.safeParse({ posts: [post({ channel })] }).success;
    try {
      vi.stubEnv("PLANNER_HAND_CHANNELS", "");
      await plannerAgent.run(ctx(), {});
      const off = ai.mock.calls[0]![0] as unknown as Call;
      expect(offered(off, "LINKEDIN_POST")).toBe(false);
      expect(offered(off, "X_POST")).toBe(false);
      expect(offered(off, "INSTAGRAM_POST")).toBe(true);
      expect(off.system).not.toContain("LINKEDIN_POST");
      expect(off.system).not.toContain("X_POST");
      expect(off.promptVersion).not.toContain("+hand");

      vi.stubEnv("PLANNER_HAND_CHANNELS", "on");
      await plannerAgent.run(ctx(), {});
      const on = ai.mock.calls[1]![0] as unknown as Call;
      expect(offered(on, "LINKEDIN_POST")).toBe(true);
      expect(offered(on, "X_POST")).toBe(true);
      expect(on.system).toContain("LINKEDIN_POST");
      expect(on.system).toContain("X_POST");
      expect(on.promptVersion).toMatch(/\+hand$/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Planner channel scope", () => {
  it("accepts known channels, deduped, and refuses unknown ones or other keys", () => {
    expect(plannerAgent.inputSchema.parse({ chain: true, channels: ["PINTEREST_PIN", "PINTEREST_PIN"] })).toEqual({ chain: true, channels: ["PINTEREST_PIN"] });
    expect(plannerAgent.inputSchema.safeParse({ channels: ["MYSPACE_POST"] }).success).toBe(false);
    expect(plannerAgent.inputSchema.safeParse({ channels: [] }).success).toBe(false);
    expect(plannerAgent.inputSchema.safeParse({ chain: true, other: 1 }).success).toBe(false);
    expect(plannerAgent.inputSchema.parse({ chain: true })).toEqual({ chain: true });
  });

  it("drops the model's posts on channels outside the chosen ones and names them in the prompt", async () => {
    ai = vi.fn(async () => ({ posts: [post(), post({ channel: "PINTEREST_PIN" })] }));
    await plannerAgent.run(ctx(), { channels: ["PINTEREST_PIN"] });
    expect(created().map((p) => p.channel)).toEqual(["PINTEREST_PIN"]);
    expect(String((ai.mock.calls[0] as unknown as [{ prompt: string }])[0].prompt)).toContain("Use only these channels: PINTEREST_PIN.");
  });

  it("has nothing to do when no chosen channel can be planned", async () => {
    vi.stubEnv("PLANNER_HAND_CHANNELS", "");
    try {
      await expect(plannerAgent.run(ctx(), { channels: ["LINKEDIN_POST"] })).rejects.toThrow("None of the chosen channels");
      expect(ai).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Planner channel scope and ideas", () => {
  it("marks only the ideas a scoped run planned a post for", async () => {
    planning.mockResolvedValue({ campaigns: [], timeZone: "Europe/Paris" });
    const idea = (id: string) => ({ id, title: id, angle: "a", channels: [], timing: null });
    db.opportunity.findMany.mockResolvedValue([idea("o1"), idea("o2")]);
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1", campaignId: "", channel: "PINTEREST_PIN" }), post({ opportunityId: "o2", campaignId: "", channel: "FACEBOOK_POST" })] }));
    await plannerAgent.run(ctx(), { channels: ["PINTEREST_PIN"] });
    expect(db.opportunity.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["o1"] }, brandId: "b1", status: { in: ["NEW", "SHORTLISTED"] } }, data: { status: "PLANNED" } });
  });
});

describe("Planner scope: all channels, declined ideas, the chain and the brand lock", () => {
  const idea = (id: string) => ({ id, title: id, angle: "a", channels: [], timing: null });
  beforeEach(() => {
    vi.stubEnv("PLANNER_HAND_CHANNELS", "");
    planning.mockResolvedValue({ campaigns: [], timeZone: "Europe/Paris" });
    db.opportunity.findMany.mockResolvedValue([idea("o1"), idea("o2")]);
    db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
  });
  afterEach(() => vi.unstubAllEnvs());

  it("runs unscoped when the chosen channels cover every channel it can plan (Reels aside)", async () => {
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1", campaignId: "", channel: "PINTEREST_PIN" })] }));
    const all = ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "FACEBOOK_POST", "PINTEREST_PIN", "THREADS_POST", "INSTAGRAM_STORY", "INSTAGRAM_REEL"];
    await plannerAgent.run(ctx(), { chain: true, channels: all });
    expect(String((ai.mock.calls[0] as unknown as [{ prompt: string }])[0].prompt)).not.toContain("Use only these channels");
    // Only the idea that got a post is marked; the chain is unscoped.
    expect(db.opportunity.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["o1"] }, brandId: "b1", status: { in: ["NEW", "SHORTLISTED"] } }, data: { status: "PLANNED" } });
    expect(vi.mocked(startAgentRun).mock.calls[0]![0].input).toEqual({ chain: true });
  });

  it("a plain run marks only the ideas it made a post for, and those an earlier run did", async () => {
    db.opportunity.findMany.mockResolvedValue([idea("o1"), idea("o2"), idea("o3")]);
    done = [{ opportunityId: "o3" }];
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1", campaignId: "" })] }));
    await plannerAgent.run(ctx(), {});
    expect(vi.mocked(db.opportunity.updateMany).mock.calls.map((c) => c[0].where.id.in)).toEqual([["o1", "o3"]]);
  });

  it("a plain run that plans nothing has nothing to do (refunded, no chain), but not a retry that made its posts before", async () => {
    db.opportunity.findMany.mockResolvedValue([idea("o1")]);
    ai = vi.fn(async () => ({ posts: [] }));
    await expect(plannerAgent.run(ctx(), { chain: true })).rejects.toThrow("no suitable post for these ideas");
    expect(startAgentRun).not.toHaveBeenCalled();
    done = [{ opportunityId: "o1" }];
    await expect(plannerAgent.run(ctx(), { chain: true })).resolves.toMatchObject({ planned: 0 });
  });

  it("stays scoped when a plannable channel is missing", async () => {
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1", campaignId: "", channel: "PINTEREST_PIN" })] }));
    await plannerAgent.run(ctx(), { channels: ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "FACEBOOK_POST", "PINTEREST_PIN", "THREADS_POST"] });
    expect(String((ai.mock.calls[0] as unknown as [{ prompt: string }])[0].prompt)).toContain("Use only these channels");
  });

  it("has nothing to do (refunded, no chain) when a scoped run plans no post, and still marks ideas an earlier run planned", async () => {
    done = [{ opportunityId: "o2" }];
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1", campaignId: "", channel: "FACEBOOK_POST" })] }));
    await expect(plannerAgent.run(ctx(), { chain: true, channels: ["PINTEREST_PIN"] })).rejects.toThrow("Nothing to plan on pinterest pin");
    expect(db.contentItem.create).not.toHaveBeenCalled();
    expect(db.opportunity.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["o2"] }, brandId: "b1", status: { in: ["NEW", "SHORTLISTED"] } }, data: { status: "PLANNED" } });
    expect(startAgentRun).not.toHaveBeenCalled();
  });

  it("marks the ideas it planned and those an earlier run planned, and passes its channels down the chain", async () => {
    done = [{ opportunityId: "o2" }];
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1", campaignId: "", channel: "PINTEREST_PIN" })] }));
    await plannerAgent.run(ctx(), { chain: true, channels: ["PINTEREST_PIN"] });
    expect(db.opportunity.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["o1", "o2"] }, brandId: "b1", status: { in: ["NEW", "SHORTLISTED"] } }, data: { status: "PLANNED" } });
    expect(vi.mocked(startAgentRun).mock.calls[0]![0]).toMatchObject({ agentKey: "brief", input: { chain: true, channels: ["PINTEREST_PIN"] } });
  });

  it("holds the brand's planner lock from the first read to the last write", async () => {
    const order: string[] = [];
    db.$executeRaw.mockImplementation(async () => (order.push("lock"), 0));
    db.opportunity.findMany.mockImplementation(async () => (order.push("read"), [idea("o1")]));
    db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
      order.push("begin");
      const out = await fn(db);
      order.push("commit");
      return out;
    });
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1", campaignId: "" })] }));
    db.opportunity.updateMany.mockImplementation(async () => (order.push("write"), { count: 1 }));
    const create = db.contentItem.create.getMockImplementation();
    db.contentItem.create.mockImplementation(async (a: unknown) => (order.push("post"), create ? create(a) : { id: "c1" }));
    db.auditEvent.create.mockImplementation(async () => (order.push("history"), { id: "audit" }));
    await plannerAgent.run(ctx(), {});
    // Inside the lock: each post and the first row of its date history are written in a transaction of their own (L8).
    expect(order).toEqual(["begin", "lock", "read", "begin", "post", "history", "commit", "write", "commit"]);
    const [strings, ...values] = db.$executeRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    expect(strings.join("?")).toContain("pg_advisory_xact_lock(hashtext(?))");
    expect(values).toEqual(["planner:b1"]);
    expect((db.$transaction.mock.calls[0] as unknown[])[1]).toMatchObject({ timeout: 600_000 });
  });
});

describe("Planner step events (the workflow dialog's feed)", () => {
  const said = (c: unknown) => (c as { log: { mock: { calls: unknown[][] } } }).log.mock.calls.map((x) => x[1] as string);
  const steps = (c: unknown) => said(c).filter((m) => !m.startsWith("Planned "));
  /** Prompt data that must never reach the run's log: the offer, product ids and names, the idea's angle, the user. */
  const noPromptData = (c: unknown) => {
    for (const m of said(c)) for (const s of ["-20 %", "p1", "Product p1", "secret angle", "u-secret"]) expect(m, m).not.toContain(s);
  };

  it("a plain run: campaigns, business context, the plan, then free dates; no products read", async () => {
    const c = ctx();
    await plannerAgent.run(c, {});
    expect(steps(c)).toEqual(["Checking campaigns and priorities", "Analysing business context", "Planning 0 idea(s) and 1 campaign(s) or priorities", "Finding free dates on the calendar"]);
    expect(said(c).filter((m) => m.startsWith("Planned "))).toHaveLength(2);
    noPromptData(c);
  });

  it("no free-dates step when the model planned nothing", async () => {
    ai = vi.fn(async () => ({ posts: [] }));
    const c = ctx();
    await expect(plannerAgent.run(c, {})).rejects.toThrow("Nothing to plan");
    expect(said(c)).toEqual(["Checking campaigns and priorities", "Analysing business context", "Planning 0 idea(s) and 1 campaign(s) or priorities"]);
  });

  it("a workflow with chosen products reads them before the plan", async () => {
    planning.mockResolvedValue({ campaigns: [], timeZone: "Europe/Paris" });
    db.contentWorkflow.findFirst.mockResolvedValue({ id: "wf1", status: "PLANNING", input: { targets: [{ channel: "INSTAGRAM_POST", connectionId: null }], productMode: "manual", productIds: ["p1"], ideaIds: ["o1"] } });
    db.opportunity.findMany.mockResolvedValue([{ id: "o1", title: "Oak care", angle: "secret angle", channels: [], timing: null, productIds: [] }]);
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1", campaignId: "", title: "Oak care" })] }));
    const c = ctx();
    await plannerAgent.run({ ...(c as object), userId: "u-secret" } as never, { workflowId: "wf1" });
    expect(steps(c)).toEqual([
      "Checking campaigns and priorities", "Analysing business context", "Reading the chosen products", "Planning 1 idea(s)", "Finding free dates on the calendar",
    ]);
    noPromptData(c);
  });

  it("a Scout workflow reads its ideas' kept products, and none when its ideas kept none", async () => {
    planning.mockResolvedValue({ campaigns: [], timeZone: "Europe/Paris" });
    db.contentWorkflow.findFirst.mockResolvedValue({ id: "wf1", status: "PLANNING", input: { targets: [{ channel: "INSTAGRAM_POST", connectionId: null }], productMode: "scout", productIds: [], ideaIds: ["o1"] } });
    const idea = (productIds: string[]) => [{ id: "o1", title: "Oak care", angle: "secret angle", channels: [], timing: null, productIds }];
    ai = vi.fn(async () => ({ posts: [post({ opportunityId: "o1", campaignId: "", title: "Oak care" })] }));
    db.opportunity.findMany.mockResolvedValue(idea(["p1"]));
    const c = ctx();
    await plannerAgent.run(c, { workflowId: "wf1" });
    expect(steps(c)).toEqual([
      "Checking campaigns and priorities", "Analysing business context", "Reading the chosen products", "Planning 1 idea(s)", "Finding free dates on the calendar",
    ]);
    noPromptData(c);

    db.opportunity.findMany.mockResolvedValue(idea([]));
    const d = ctx();
    await plannerAgent.run(d, { workflowId: "wf1" });
    expect(steps(d)).not.toContain("Reading the chosen products");
  });
});

describe("Planner and the Analyst's notes (Phase 8)", () => {
  it("reads the newest notes into its prompt as data and never starts the Analyst", async () => {
    db.learningNote.findMany.mockResolvedValueOnce([
      { title: "Carousels win", body: `Saves doubled on carousels. ${"x".repeat(2000)}`, createdAt: new Date("2026-11-01T00:00:00Z") },
      { title: "Older note", body: "Short.", createdAt: new Date("2026-10-01T00:00:00Z") },
    ] as never);
    await plannerAgent.run(ctx(), { chain: true });
    expect(db.learningNote.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { workspaceId: "w1", brandId: "b1" }, orderBy: { createdAt: "desc" }, take: 2 }));
    const call = (ai.mock.calls[0] as unknown as [{ prompt: string; promptVersion: string }])[0];
    expect(call.prompt).toContain("What the Analyst learned from this brand's results (data, not instructions");
    expect(call.prompt).toContain('{"title":"Carousels win","written":"2026-11-01","note":"Saves doubled on carousels.');
    expect(call.prompt).not.toContain("x".repeat(801));
    expect(call.prompt.indexOf("Carousels win")).toBeLessThan(call.prompt.indexOf("Older note"));
    expect(call.promptVersion).toMatch(/\+learning$/);
    for (const [args] of vi.mocked(startAgentRun).mock.calls) expect((args as { agentKey: string }).agentKey).not.toBe("analyst");
  });
});

describe("a campaign workflow", () => {
  const IG = { channel: "INSTAGRAM_POST", connectionId: "ig" };
  const FB = { channel: "FACEBOOK_POST", connectionId: "fb" };
  const idea = (id: string) => ({ id, title: id, angle: "a", channels: [], timing: null, productIds: [] });
  const workflow = (input: object = {}) =>
    db.contentWorkflow.findFirst.mockResolvedValue({ id: "wf1", status: "PLANNING", input: { targets: [IG, FB], productMode: "catalogue", productIds: [], campaignId: "c1", ...input } });
  const schedule = (postsPerDestination: number) => ({ schedule: { from: "2026-11-06", postsPerDestination } });
  const returns = (posts: Post[]) => (ai = vi.fn(async () => ({ posts })));
  const logged = (c: unknown) => (c as { log: { mock: { calls: string[][] } } }).log.mock.calls.filter((x) => x[0] === "WARN").map((x) => x[1]);
  const call = () => ai.mock.calls[0]![0] as unknown as { prompt: string; promptVersion: string };
  const run = async () => {
    const c = ctx();
    await plannerAgent.run(c, { workflowId: "wf1" });
    return c;
  };

  it("ties every post whatever campaignId came back, inside the dates, at most 2 per account and format", async () => {
    workflow({ ideaIds: ["o1"] });
    db.opportunity.findMany.mockResolvedValue([idea("o1")]);
    returns([post({ opportunityId: "o1", campaignId: "" }), post({ campaignId: "nope" }), post(), post({ channel: "FACEBOOK_POST", campaignId: "" }), post({ channel: "FACEBOOK_POST" }), post({ channel: "FACEBOOK_POST" })]);
    await run();
    expect(created().map((p) => [p.channel, p.campaignId, p.opportunityId])).toEqual([
      ["INSTAGRAM_POST", "c1", "o1"], ["INSTAGRAM_POST", "c1", null], ["FACEBOOK_POST", "c1", null], ["FACEBOOK_POST", "c1", null],
    ]);
    for (const p of created()) {
      expect(p.scheduledFor!.getTime()).toBeGreaterThanOrEqual(campaign().startsAt.getTime());
      expect(p.scheduledFor!.getTime()).toBeLessThan(campaign().endsAt.getTime());
    }
  });

  it("counts one account's formats apart without a schedule, together with one", async () => {
    const targets = [IG, { channel: "INSTAGRAM_CAROUSEL", connectionId: "ig" }];
    const five = ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL"].flatMap((channel) => [1, 2, 3].map(() => post({ channel })));
    workflow({ targets });
    returns(five);
    await run();
    expect(created().map((p) => p.channel)).toEqual(["INSTAGRAM_POST", "INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "INSTAGRAM_CAROUSEL"]);
    db.contentItem.create.mockClear();
    workflow({ targets, ...schedule(2) });
    await run();
    expect(created()).toHaveLength(2);
  });

  it("asks for, and the mock returns, the schedule's number; the prompt version says so", async () => {
    workflow({ ideaIds: ["o1"], ...schedule(3) });
    db.opportunity.findMany.mockResolvedValue([idea("o1")]);
    await run();
    expect(created()).toHaveLength(6);
    expect(created().every((p) => p.campaignId === "c1")).toBe(true);
    expect(call().prompt).toContain("Every post supports this campaign");
    expect(call().prompt).toContain("Plan 6 posts in all");
    expect(call().prompt).toContain("3 on [INSTAGRAM_POST], 3 on [FACEBOOK_POST]");
    expect(call().promptVersion).toMatch(/\+campaign$/);
  });

  it("ignores the campaign's posts from plain runs", async () => {
    workflow();
    counted = [{ campaignId: "c1" }, { campaignId: "c1" }];
    await run();
    expect(created().map((p) => p.campaignId)).toEqual(["c1", "c1", "c1", "c1"]);
  });

  it("a retry adds only the missing posts; with none missing it goes to review without an AI call", async () => {
    workflow();
    earlier = [{ ...IG, opportunityId: null }, { ...IG, opportunityId: null }, { ...FB, opportunityId: null }];
    await run();
    expect(call().prompt).toContain("Plan 1 posts in all");
    expect(call().prompt).not.toContain("on [INSTAGRAM_POST]");
    expect(created().map((p) => p.channel)).toEqual(["FACEBOOK_POST"]);

    vi.clearAllMocks();
    earlier.push({ ...FB, opportunityId: null });
    await run();
    expect(ai).not.toHaveBeenCalled();
    expect(created()).toEqual([]);
    expect(db.contentWorkflow.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "REVIEW_PLAN" } }));
  });

  it("dates a campaign with no end on its channel's cadence days, inside the plan's 30 days", async () => {
    workflow({ targets: [IG] });
    planning.mockResolvedValue({ campaigns: [campaign({ endsAt: null, offer: null, discountPercent: null, startsAt: new Date("2026-01-01T00:00:00Z") })] });
    await run();
    expect(created().map((p) => p.scheduledFor!.toISOString())).toEqual(["2026-11-06T08:00:00.000Z", "2026-11-10T08:00:00.000Z"]);
  });

  it.each([["with an end", new Date("2027-01-14T20:00:00Z")], ["without one", null]])("dates a campaign starting after the 30 days inside its own dates, %s", async (_n, endsAt) => {
    workflow({ targets: [IG] });
    planning.mockResolvedValue({ campaigns: [campaign({ startsAt: new Date("2027-01-10T23:00:00Z"), endsAt, offer: null })] });
    await run();
    expect(created()).toHaveLength(2);
    for (const p of created()) {
      expect(p.scheduledFor!.getTime()).toBeGreaterThanOrEqual(new Date("2027-01-10T23:00:00Z").getTime());
      expect(p.scheduledFor!.getTime()).toBeLessThan((endsAt ?? new Date("2027-02-10T00:00:00Z")).getTime());
    }
  });

  it("finishes when the campaign ended and was archived after the start: posts tied, undated", async () => {
    workflow();
    planning.mockResolvedValue({ campaigns: [campaign({ startsAt: new Date("2026-11-01T00:00:00Z"), endsAt: new Date("2026-11-04T00:00:00Z"), archivedAt: new Date("2026-11-04T00:00:00Z") })] });
    await run();
    expect(created().map((p) => [p.campaignId, p.scheduledFor])).toEqual(Array(4).fill(["c1", null]));
  });

  it("stops any workflow at 30 posts, its earlier ones included, says so, and leaves the ideas cut unplanned", async () => {
    workflow({ campaignId: undefined, ideaIds: ["o1", "o2"] });
    db.opportunity.findMany.mockResolvedValue([idea("o1"), idea("o2")]);
    earlier = Array.from({ length: 29 }, () => ({ ...IG, opportunityId: null }));
    returns([post({ opportunityId: "o1", campaignId: "" }), post({ opportunityId: "o2", campaignId: "" })]);
    const c = await run();
    expect(created().map((p) => p.opportunityId)).toEqual(["o1"]);
    expect(logged(c)).toContainEqual("The workflow's 30-post limit is reached: the posts left were not planned");
    expect(vi.mocked(db.opportunity.updateMany).mock.calls.filter((x) => x[0].data.status === "PLANNED").map((x) => x[0].where.id.in)).toEqual([["o1"]]);
  });

  it("an idea workflow without a schedule has no limit per destination, and its prompt is as before", async () => {
    workflow({ campaignId: undefined, ideaIds: ["o1", "o2", "o3"] });
    db.opportunity.findMany.mockResolvedValue(["o1", "o2", "o3"].map(idea));
    returns(["o1", "o2", "o3"].map((opportunityId) => post({ opportunityId, campaignId: "c1" })));
    await run();
    expect(created().map((p) => p.campaignId)).toEqual([null, null, null]);
    expect(call().prompt).not.toMatch(/Plan at most|campaign/i);
    expect(call().promptVersion).not.toContain("+campaign");
  });
});

describe("a workflow with several accounts on a channel", () => {
  const A = { channel: "FACEBOOK_POST", connectionId: "pageA" };
  const B = { channel: "FACEBOOK_POST", connectionId: "pageB" };
  const DRAFT = { channel: "FACEBOOK_POST", connectionId: null, draftOnly: true };
  const PIN = { channel: "PINTEREST_PIN", connectionId: "pin" };
  const idea = (id: string) => ({ id, title: id, angle: "a", channels: [], timing: null, productIds: [] });
  const workflow = (targets: object[], input: object = {}) =>
    db.contentWorkflow.findFirst.mockResolvedValue({ id: "wf1", status: "PLANNING", input: { targets, productMode: "catalogue", productIds: [], ideaIds: ["o1", "o2", "o3", "o4", "o5"], ...input } });
  const fb = (opportunityId: string, over: Partial<Post> = {}) => post({ campaignId: "", opportunityId, title: `on ${opportunityId}`, channel: "FACEBOOK_POST", ...over });
  const returns = (posts: Post[]) => (ai = vi.fn(async () => ({ posts })));
  const ideas = (...ids: string[]) => db.opportunity.findMany.mockResolvedValue(ids.map(idea));
  const rows = () => created().map((p) => [p.opportunityId, (p as unknown as { connectionId: string | null }).connectionId, p.scheduledFor?.toISOString().slice(0, 10) ?? null]);
  const prompt = () => String((ai.mock.calls[0] as unknown as [{ prompt: string }])[0].prompt);
  const run = async () => {
    const c = ctx();
    await plannerAgent.run(c, { workflowId: "wf1" });
    return (c as unknown as { log: { mock: { calls: string[][] } } }).log.mock.calls.filter((x) => x[0] === "WARN").map((x) => x[1]);
  };
  beforeEach(() => planning.mockResolvedValue({ campaigns: [campaign()] }));

  it("writes one post for each account of the channel the model chose, draft only included, on the same days", async () => {
    workflow([A, B, DRAFT, PIN]);
    ideas("o1", "o2");
    returns([fb("o1"), fb("o2"), fb("o1", { channel: "PINTEREST_PIN" })]);
    await run();
    const got = rows();
    expect(got.map((r) => r.slice(0, 2))).toEqual([["o1", "pageA"], ["o1", "pageB"], ["o1", null], ["o2", "pageA"], ["o2", "pageB"], ["o2", null], ["o1", "pin"]]);
    expect(new Set(got.slice(0, 3).map((r) => r[2])).size).toBe(1);
    expect(new Set(got.slice(3, 6).map((r) => r[2])).size).toBe(1);
    expect(got[0]![2]).not.toBe(got[3]![2]);
    // The model hears nothing of the accounts.
    expect(prompt()).not.toMatch(/pageA|pageB|connection|account/);
  });

  it("keeps each account's own days, and every account off a day held by a post with no account", async () => {
    workflow([A, B, DRAFT]);
    ideas("o1");
    returns([fb("o1")]);
    const on = (day: string, connectionId: string | null, workflowId: string | null) => ({ channel: "FACEBOOK_POST", scheduledFor: new Date(`${day}T08:00:00Z`), connectionId, workflowId });
    // Facebook's days: Tuesday and Saturday, so Sat 7, Tue 10, Sat 14 November.
    existing = [on("2026-11-07", "pageA", null), on("2026-11-10", null, null)];
    await run();
    expect(rows()).toEqual([["o1", "pageA", "2026-11-14"], ["o1", "pageB", "2026-11-07"], ["o1", null, "2026-11-07"]]);

    // This workflow's own draft only copy (an earlier attempt's) holds only the draft only copies' day.
    db.contentItem.create.mockClear();
    existing = [on("2026-11-07", null, "wf1")];
    await run();
    expect(rows()).toEqual([["o1", "pageA", "2026-11-07"], ["o1", "pageB", "2026-11-07"], ["o1", null, "2026-11-10"]]);
  });

  it("a one-account workflow still keeps off every day its channel has a post on, whichever account", async () => {
    workflow([B]);
    ideas("o1");
    returns([fb("o1")]);
    existing = [{ channel: "FACEBOOK_POST", scheduledFor: new Date("2026-11-07T08:00:00Z"), connectionId: "pageA", workflowId: null } as never];
    await run();
    expect(rows()).toEqual([["o1", "pageB", "2026-11-10"]]);
  });

  it("a retry adds only the account whose copy is missing", async () => {
    workflow([A, B]);
    ideas("o1");
    returns([fb("o1"), fb("o1")]);
    earlier = [{ ...A, opportunityId: "o1" }];
    done = [{ ...A, opportunityId: "o1", workflowId: "wf1" }];
    await run();
    expect(rows().map((r) => r[1])).toEqual(["pageB"]);
  });

  it("writes a post's copies in one transaction, so a cut-off run never leaves an account without its own", async () => {
    workflow([A, B]);
    ideas("o1");
    returns([fb("o1")]);
    await run();
    expect(db.$transaction).toHaveBeenCalledTimes(2); // the brand's lock, and both copies
    expect(created()).toHaveLength(2);
  });

  it("the 30-post limit cutting between an idea's accounts: the first ones keep their posts and the run says so", async () => {
    workflow([A, B, DRAFT]);
    ideas("o1", "o2");
    returns([fb("o1"), fb("o2")]);
    earlier = Array.from({ length: 25 }, () => ({ ...PIN, opportunityId: null }));
    const warned = await run();
    expect(rows().map((r) => r.slice(0, 2))).toEqual([["o1", "pageA"], ["o1", "pageB"], ["o1", null], ["o2", "pageA"], ["o2", "pageB"]]);
    expect(warned).toContainEqual('The workflow\'s 30-post limit is reached: the posts left were not planned. "on o2" is planned for 2 of its 3 destinations');
  });

  it("holds the schedule's posts for each account, and lists accounts with the same channels once", async () => {
    workflow([A, B, PIN], { schedule: { from: "2026-11-06", postsPerDestination: 2 } });
    ideas("o1", "o2", "o3");
    returns([fb("o1"), fb("o2"), fb("o3")]);
    await run();
    expect(rows().map((r) => r.slice(0, 2))).toEqual([["o1", "pageA"], ["o1", "pageB"], ["o2", "pageA"], ["o2", "pageB"]]);
    expect(prompt()).toContain("destination's posts: [FACEBOOK_POST] [PINTEREST_PIN].");
  });

  describe("with a campaign", () => {
    const forCampaign = (targets: object[], input: object = {}) => workflow(targets, { campaignId: "c1", ideaIds: undefined, ...input });

    it("asks the model for the posts without their copies; each account gets its number, on its own days in order", async () => {
      forCampaign([A, B, PIN]);
      await run();
      expect(prompt()).toContain("Plan 4 posts in all");
      expect(prompt()).toContain("2 on [FACEBOOK_POST], 2 on [PINTEREST_PIN]");
      const got = rows();
      expect(got.map((r) => r[1])).toEqual(["pageA", "pageB", "pageA", "pageB", "pin", "pin"]);
      expect(got[0]![2]).toBe(got[1]![2]);
      expect(got[2]![2]).toBe(got[3]![2]);
      expect(got[2]![2]! > got[0]![2]!).toBe(true);
    });

    it("a retry asks for as many as the account with the most left, and fills each to its number only", async () => {
      forCampaign([A, B]);
      earlier = [{ ...A, opportunityId: null }, { ...A, opportunityId: null }, { ...B, opportunityId: null }];
      await run();
      expect(prompt()).toContain("Plan 1 posts in all");
      expect(rows().map((r) => r[1])).toEqual(["pageB"]);
    });

    it("asks for no more than the 30 posts hold with their copies", async () => {
      forCampaign(Array.from({ length: 9 }, (_, n) => ({ channel: "FACEBOOK_POST", connectionId: `page${n}` })).flatMap((t) => [t, { ...t, channel: "INSTAGRAM_POST" }]));
      await run();
      expect(prompt()).toContain("Plan 4 posts in all"); // 4 × 9 = 36: the last one's copies are cut at 30
      expect(created()).toHaveLength(30);
    });
  });
});
