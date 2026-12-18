import { beforeEach, describe, expect, it, vi } from "vitest";

// The four-eyes rule (decide): someone who wrote the latest draft can't approve it while someone else could. The post
// view (releaseState) says so up front with the same rule, so the app doesn't offer an Approve the server refuses.
const db = vi.hoisted(() => {
  const d = {
    $executeRaw: vi.fn(async () => 0),
    $transaction: vi.fn(async (arg: unknown): Promise<unknown> => (typeof arg === "function" ? (arg as (tx: unknown) => unknown)(d) : Promise.all(arg as unknown[]))),
    contentItem: { findMany: async () => [], findFirst: vi.fn(), update: vi.fn(async () => ({})) },
    contentVersion: { findMany: vi.fn(async () => []) },
    approvalDecision: { findFirst: vi.fn(async () => null), findMany: vi.fn(async (): Promise<object[]> => []), create: vi.fn(async ({ data }: { data: object }) => ({ id: "d-new", ...data })) },
    auditEvent: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    brandProfile: { findFirst: vi.fn(async () => null) },
    publicationAttempt: { findMany: vi.fn(async (): Promise<object[]> => []) },
    integrationConnection: { findMany: vi.fn(async (): Promise<object[]> => []) },
    user: { findMany: vi.fn(async (): Promise<object[]> => []) },
    brand: { findFirst: vi.fn(async () => ({ profile: {}, campaigns: [] })) },
  };
  return d;
});
const other = vi.hoisted(() => vi.fn());
const held = vi.hoisted(() => vi.fn(async () => new Set<string>()));

vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/catalog/linked", () => ({ linkedProducts: vi.fn(async () => []) }));
vi.mock("@/server/auth/permissions", () => ({ requirePermission: vi.fn(async () => undefined), hasOtherApprover: other, effectivePermissions: held, OWN_WORK_KEY: "project.members.manage" }));

import { decide, OWN_DRAFT_REFUSAL, releaseState } from "@/server/services/publishing";

const scope = { workspaceId: "w1", brandId: "b1" };
const approver = new Set(["brand.read", "content.approve"]);
const latest = (createdBy: string) => ({ id: "v2", version: 2, body: { caption: "Oak" }, createdBy, checks: [{ overall: "PASS", results: [] }] });
const item = (createdBy: string, over: object = {}) => ({ id: "i1", ...scope, channel: "INSTAGRAM_POST", status: "AWAITING_APPROVAL", studio: false, title: "Oak", productIds: [], campaignId: null, scheduledFor: null, versions: [latest(createdBy)], ...over });
const approve = (userId: string) => decide({ ...scope, userId, itemId: "i1", version: 2, verdict: "APPROVED", seenScheduledFor: null, byClient: false });
const view = (userId?: string, perms: ReadonlySet<string> = approver) => releaseState(scope, "i1", perms, userId);

beforeEach(() => {
  vi.clearAllMocks();
  other.mockResolvedValue(true);
});

describe("approving your own draft", () => {
  it("is refused while someone else can approve, and the post view says so with the same sentence", async () => {
    db.contentItem.findFirst.mockResolvedValue(item("ana"));
    await expect(approve("ana")).rejects.toMatchObject({ status: 403, message: OWN_DRAFT_REFUSAL });
    expect((await view("ana")).approveRefusal).toBe(OWN_DRAFT_REFUSAL);
    expect(other).toHaveBeenLastCalledWith("w1", "b1", "ana");
  });

  it("is allowed when nobody else can approve (a one-person business)", async () => {
    other.mockResolvedValue(false);
    db.contentItem.findFirst.mockResolvedValue(item("ana"));
    expect((await view("ana")).approveRefusal).toBeNull();
    await approve("ana");
    expect(db.approvalDecision.create).toHaveBeenCalled();
  });

  it("is allowed for whoever runs the project (Owner, Admin, Project admin), also while someone else can approve", async () => {
    held.mockResolvedValueOnce(new Set(["content.approve", "project.members.manage"]));
    db.contentItem.findFirst.mockResolvedValue(item("ana"));
    expect((await view("ana", new Set(["brand.read", "content.approve", "project.members.manage"]))).approveRefusal).toBeNull();
    await approve("ana");
    expect(db.approvalDecision.create).toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
  });

  it("is allowed for a studio reel (made and sent by the same person)", async () => {
    db.contentItem.findFirst.mockResolvedValue(item("ana", { studio: true }));
    expect((await view("ana")).approveRefusal).toBeNull();
    expect(other).not.toHaveBeenCalled();
  });

  it("someone else's draft needs no member read", async () => {
    db.contentItem.findFirst.mockResolvedValue(item("writer"));
    expect((await view("ana")).approveRefusal).toBeNull();
    await approve("ana");
    expect(other).not.toHaveBeenCalled();
  });

  it("says nothing to people who can't approve, or when nobody is named", async () => {
    db.contentItem.findFirst.mockResolvedValue(item("ana"));
    expect((await view("ana", new Set(["brand.read"]))).approveRefusal).toBeNull();
    expect((await view(undefined)).approveRefusal).toBeNull();
    expect(other).not.toHaveBeenCalled();
  });

  it("reads the members only where Approve shows: awaiting approval, or approved (approve anyway)", async () => {
    for (const status of ["BRIEF_READY", "SCHEDULED", "PUBLISHING", "PUBLISHED"]) {
      db.contentItem.findFirst.mockResolvedValue(item("ana", { status }));
      expect((await view("ana")).approveRefusal, status).toBeNull();
    }
    expect(other).not.toHaveBeenCalled();
    db.contentItem.findFirst.mockResolvedValue(item("ana", { status: "APPROVED" }));
    expect((await view("ana")).approveRefusal).toBe(OWN_DRAFT_REFUSAL);
  });

  it("a post with no draft yet has nothing to refuse", async () => {
    db.contentItem.findFirst.mockResolvedValue(item("ana", { versions: [], status: "PLANNED" }));
    expect((await view("ana")).approveRefusal).toBeNull();
  });
});
