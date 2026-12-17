import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  brandProfile: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  contentItem: { findFirst: vi.fn() },
  integrationConnection: { findFirst: vi.fn() },
  contentWorkflow: { findFirst: vi.fn() },
  agentRun: { count: vi.fn(async () => 0) },
  auditEvent: { findMany: vi.fn() },
}));
const spend = vi.hoisted(() => vi.fn());
const refund = vi.hoisted(() => vi.fn());
const start = vi.hoisted(() => vi.fn());
const schedule = vi.hoisted(() => vi.fn());

// Plans are tested in subscriptions.test.ts; here every workspace has one.
vi.mock("@/server/services/subscriptions", () => ({ requirePlan: vi.fn(async () => undefined), PlanRequiredError: class extends Error {} }));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/agents/engine", () => ({ startAgentRun: start }));
vi.mock("@/server/services/credits", () => ({
  CREDIT_COSTS: { manualRun: 5 },
  InsufficientCreditsError: class extends Error {},
  spendCredits: spend,
  refundCharge: refund,
}));
vi.mock("@/server/services/publishing", () => ({
  schedulePublication: schedule,
  publishRequirements: (channel: string) => ({ provider: channel === "PINTEREST_PIN" ? "PINTEREST" : "INSTAGRAM", needsBoard: channel === "PINTEREST_PIN" }),
  PublishingError: class extends Error {},
}));

import { AutomationsChange, autoPublish, runMonthlyPlans } from "@/server/services/automations";

const scope = { workspaceId: "w1", brandId: "b1", userId: "u1" };
const later = new Date(Date.now() + 86_400_000);

beforeEach(() => {
  vi.resetAllMocks();
  db.auditEvent.findMany.mockResolvedValue([]);
});

describe("monthly content plan", () => {
  it("runs only on the 1st, charges once per brand and month, and starts the chain with that charge", async () => {
    db.brandProfile.findMany.mockResolvedValue([{ workspaceId: "w1", brandId: "b1" }]);
    spend.mockResolvedValue("c1");
    start.mockResolvedValue({ input: { chain: true, chargeId: "c1" } });
    await runMonthlyPlans(new Date("2026-12-02T03:00:00Z"));
    expect(spend).not.toHaveBeenCalled();
    await runMonthlyPlans(new Date("2026-12-01T03:00:00Z"));
    expect(spend).toHaveBeenCalledWith(expect.objectContaining({ amount: 5, refId: "monthly-plan:b1:2026-12" }));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "planner", input: { chain: true }, prepaidChargeId: "c1" }));
    expect(refund).not.toHaveBeenCalled();
  });

  it("doesn't run again in a month it already ran (a retried sweep)", async () => {
    db.brandProfile.findMany.mockResolvedValue([{ workspaceId: "w1", brandId: "b1" }]);
    db.agentRun.count.mockResolvedValueOnce(1);
    await runMonthlyPlans(new Date("2026-12-01T09:00:00Z"));
    expect(spend).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("a change carries only the switch sent, so turning one on leaves the other alone", () => {
    expect(AutomationsChange.parse({ autoPublish: true })).toEqual({ autoPublish: true });
    expect(AutomationsChange.safeParse({ autoPublish: true, other: 1 }).success).toBe(false);
  });

  it("gives the credits back when a Planner run was already going", async () => {
    db.brandProfile.findMany.mockResolvedValue([{ workspaceId: "w1", brandId: "b1" }]);
    spend.mockResolvedValue("c1");
    start.mockResolvedValue({ input: { chain: true, chargeId: "other" } });
    await runMonthlyPlans(new Date("2026-12-01T03:00:00Z"));
    expect(refund).toHaveBeenCalledWith("w1", "c1");
  });
});

describe("auto-publish", () => {
  const approved = (over: object = {}) => ({ channel: "INSTAGRAM_POST", scheduledFor: later, versions: [{ version: 2, body: { photoKeys: ["w1/b1/p.jpg"] } }], ...over });

  it("schedules an approved post with a date on the connected account, sending no pictures (scheduling posts the approved ones)", async () => {
    db.brandProfile.findFirst.mockResolvedValue({ automations: { autoPublish: true } });
    db.contentItem.findFirst.mockResolvedValue(approved());
    db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
    await autoPublish(scope, "i1");
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ itemId: "i1", version: 2, connectionId: "c1", runAt: later }));
    expect(schedule.mock.calls[0]![0]).not.toHaveProperty("mediaKeys");
  });

  it("does nothing when it's off, the date has passed, there's no account or a board to choose", async () => {
    db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
    db.brandProfile.findFirst.mockResolvedValue({ automations: { autoPublish: false } });
    db.contentItem.findFirst.mockResolvedValue(approved());
    await autoPublish(scope, "i1");
    db.brandProfile.findFirst.mockResolvedValue({ automations: { autoPublish: true } });
    db.contentItem.findFirst.mockResolvedValue(approved({ scheduledFor: new Date(Date.now() - 1000) }));
    await autoPublish(scope, "i1");
    db.contentItem.findFirst.mockResolvedValue(approved({ channel: "PINTEREST_PIN" }));
    await autoPublish(scope, "i1");
    db.contentItem.findFirst.mockResolvedValue(approved());
    db.integrationConnection.findFirst.mockResolvedValue(null);
    await autoPublish(scope, "i1");
    expect(schedule).not.toHaveBeenCalled();
  });

  it("never books a studio reel: its approval is not a schedule, whichever client sent it", async () => {
    db.brandProfile.findFirst.mockResolvedValue({ automations: { autoPublish: true } });
    db.contentItem.findFirst.mockResolvedValue(approved({ channel: "INSTAGRAM_REEL", studio: true }));
    db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
    await autoPublish(scope, "i1");
    expect(schedule).not.toHaveBeenCalled();
  });

  it("never throws: a refused schedule leaves the post approved", async () => {
    db.brandProfile.findFirst.mockResolvedValue({ automations: { autoPublish: true } });
    db.contentItem.findFirst.mockResolvedValue(approved());
    db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
    schedule.mockRejectedValue(new Error("nope"));
    await expect(autoPublish(scope, "i1")).resolves.toBeUndefined();
  });
  describe("a post planned for an account", () => {
    beforeEach(() => db.brandProfile.findFirst.mockResolvedValue({ automations: { autoPublish: true } }));

    it("goes out on exactly the planned account, checked as this brand's, this network's and active", async () => {
      db.contentItem.findFirst.mockResolvedValue(approved({ workflowId: "wf1", connectionId: "planned" }));
      db.integrationConnection.findFirst.mockResolvedValue({ id: "planned" });
      await autoPublish(scope, "i1");
      expect(db.integrationConnection.findFirst).toHaveBeenCalledTimes(1);
      expect(db.integrationConnection.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: "planned", workspaceId: "w1", brandId: "b1", provider: "INSTAGRAM", status: "ACTIVE" },
      }));
      expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ itemId: "i1", connectionId: "planned" }));
    });

    it("is skipped when the planned account isn't active, with no other account tried", async () => {
      db.contentItem.findFirst.mockResolvedValue(approved({ workflowId: "wf1", connectionId: "planned" }));
      db.integrationConnection.findFirst.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? null : { id: "other" }));
      await autoPublish(scope, "i1");
      expect(db.integrationConnection.findFirst).toHaveBeenCalledTimes(1);
      expect(schedule).not.toHaveBeenCalled();
    });

    it("never auto-publishes a workflow post planned draft-only, even with an account connected now", async () => {
      db.contentItem.findFirst.mockResolvedValue(approved({ workflowId: "wf1", connectionId: null }));
      db.contentWorkflow.findFirst.mockResolvedValue({ input: { start: "planner", targets: [{ channel: "INSTAGRAM_POST", connectionId: null }] } });
      db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
      await autoPublish(scope, "i1");
      expect(schedule).not.toHaveBeenCalled();
      // A workflow stored before "start" was recorded was a Planner start: draft-only too; and one that can't be read.
      db.contentWorkflow.findFirst.mockResolvedValue({ input: { targets: [] } });
      await autoPublish(scope, "i1");
      db.contentWorkflow.findFirst.mockResolvedValue(null);
      await autoPublish(scope, "i1");
      expect(schedule).not.toHaveBeenCalled();
    });

    it("a workflow target's draftOnly flag decides: true never publishes, false takes the first active account", async () => {
      db.contentItem.findFirst.mockResolvedValue(approved({ workflowId: "wf1", connectionId: null }));
      db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
      db.contentWorkflow.findFirst.mockResolvedValue({ input: { start: "planner", targets: [{ channel: "INSTAGRAM_POST", connectionId: null, draftOnly: true }] } });
      await autoPublish(scope, "i1");
      expect(schedule).not.toHaveBeenCalled();
      // The wizard couldn't read the connections: bound to no account, as before workflows.
      db.contentWorkflow.findFirst.mockResolvedValue({ input: { start: "planner", targets: [{ channel: "INSTAGRAM_POST", connectionId: null, draftOnly: false }] } });
      await autoPublish(scope, "i1");
      expect(db.integrationConnection.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { brandId: "b1", provider: "INSTAGRAM", status: "ACTIVE" } }));
      expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "c1" }));
    });

    it("the flag is read for the post's own channel", async () => {
      db.contentItem.findFirst.mockResolvedValue(approved({ workflowId: "wf1", connectionId: null }));
      db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
      db.contentWorkflow.findFirst.mockResolvedValue({
        input: { start: "planner", targets: [{ channel: "FACEBOOK_POST", connectionId: null, draftOnly: false }, { channel: "INSTAGRAM_POST", connectionId: null, draftOnly: true }] },
      });
      await autoPublish(scope, "i1");
      expect(schedule).not.toHaveBeenCalled();
    });

    it("with several targets on its channel a post with no account is never booked, whatever the start or the order", async () => {
      db.contentItem.findFirst.mockResolvedValue(approved({ workflowId: "wf1", connectionId: null }));
      db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
      const none = { channel: "INSTAGRAM_POST", connectionId: null, draftOnly: false };
      const account = { channel: "INSTAGRAM_POST", connectionId: "c1" };
      for (const targets of [[none, account], [account, none], [account, { ...account, connectionId: "c2" }]]) {
        for (const start of ["planner", "scout", "brief"]) {
          db.contentWorkflow.findFirst.mockResolvedValue({ input: { start, targets } });
          await autoPublish(scope, "i1");
        }
      }
      expect(schedule).not.toHaveBeenCalled();
    });

    describe("a post whose type a person changed follows the target of the type it was planned as", () => {
      const planned = (draftOnly: boolean) => ({ input: { start: "planner", targets: [{ channel: "INSTAGRAM_POST", connectionId: null, draftOnly }, { channel: "INSTAGRAM_REEL", connectionId: null, draftOnly: !draftOnly }] } });
      beforeEach(() => {
        db.contentItem.findFirst.mockResolvedValue(approved({ workflowId: "wf1", connectionId: null, channel: "INSTAGRAM_REEL" }));
        db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
        // Post to carousel (v2), then to reel (v4): the first change names the planned type.
        db.auditEvent.findMany.mockResolvedValue([
          { metadata: { version: 2, type: { from: "INSTAGRAM_POST", to: "INSTAGRAM_CAROUSEL", version: 2 } } },
          { metadata: { version: 3, from: "APPROVED" } },
          { metadata: { version: 4, type: { from: "INSTAGRAM_CAROUSEL", to: "INSTAGRAM_REEL", version: 4 } } },
        ]);
      });
      it("planned draft-only: never booked, whatever the new type's target says", async () => {
        db.contentWorkflow.findFirst.mockResolvedValue(planned(true));
        await autoPublish(scope, "i1");
        expect(schedule).not.toHaveBeenCalled();
      });
      it("planned to publish: booked, though its new type has no target", async () => {
        db.contentWorkflow.findFirst.mockResolvedValue({ input: { start: "planner", targets: planned(false).input.targets.slice(0, 1) } });
        await autoPublish(scope, "i1");
        expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "c1" }));
      });
    });

    it("a post planned outside a workflow and carried on by a brief start keeps the first active account", async () => {
      db.contentItem.findFirst.mockResolvedValue(approved({ workflowId: "wf1", connectionId: null }));
      db.contentWorkflow.findFirst.mockResolvedValue({ input: { start: "brief", targets: [] } });
      db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
      await autoPublish(scope, "i1");
      expect(db.contentWorkflow.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "wf1", workspaceId: "w1", brandId: "b1" } }));
      expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "c1" }));
    });

    it("a post in no workflow is unchanged: the brand's first active account", async () => {
      db.contentItem.findFirst.mockResolvedValue(approved({ workflowId: null, connectionId: null }));
      db.integrationConnection.findFirst.mockResolvedValue({ id: "c1" });
      await autoPublish(scope, "i1");
      expect(db.contentWorkflow.findFirst).not.toHaveBeenCalled();
      expect(db.integrationConnection.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { brandId: "b1", provider: "INSTAGRAM", status: "ACTIVE" } }));
      expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "c1" }));
    });
  });
});
