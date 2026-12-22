import { beforeEach, describe, expect, it, vi } from "vitest";

// The owner's refusal rule in the reels chat: a leak or ignore-instructions attempt gets the fixed answer, no
// scriptwriter call and nothing counted; promo work goes to the scriptwriter.
const m = vi.hoisted(() => ({
  requirePlan: vi.fn(),
  limit: vi.fn(),
  claim: vi.fn(),
  drop: vi.fn(),
  write: vi.fn(),
  item: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
}));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: m.requirePlan }));
vi.mock("@/server/auth/rate-limit", async (orig) => ({ ...(await orig<object>()), hitRateLimit: m.limit }));
vi.mock("@/server/db/transient", () => ({ claimTransient: m.claim, dropTransient: m.drop }));
vi.mock("@/server/reels/agents", () => ({ writePlan: m.write, directScenes: vi.fn() }));
vi.mock("@/server/content/knowledge", () => ({ brandKnowledge: vi.fn(async () => ({ text: "" })), productPhotos: vi.fn(async () => [{ key: "w1/b1/p.jpg", title: "P" }]) }));
vi.mock("@/server/db/prisma", () => ({ prisma: { contentItem: m.item, $transaction: vi.fn(), opportunity: { findFirst: vi.fn() } } }));
vi.mock("@/server/reels/presenters", () => ({ donePresenter: vi.fn() }));
vi.mock("@/server/reels/ownership", () => ({ planOwnershipProblems: vi.fn(async () => []) }));
vi.mock("@/server/reels/recordings", () => ({ settleRecordings: vi.fn() }));
vi.mock("@/server/reels/render", async (orig) => ({ ...(await orig<object>()), renderView: vi.fn(), renderFailure: vi.fn() }));

import { CANT_HELP } from "@/server/ai/refusal";
import { REVIEW_LANGUAGES } from "@/server/google/review-language";
import { ReelPlan } from "@/server/reels/plan";
import { chatPlan, createReel } from "@/server/reels/service";
import { LEAKS, PROMOS } from "./fixtures/refusal-cases";

const scope = { workspaceId: "w1", brandId: "b1", userId: "u1" };
const WROTE = new Error("scriptwriter ran");
const scene = { photoKey: "w1/b1/p.jpg", shot: "Wide", direction: "push in", onScreenText: "Votre table ?", voiceText: "Et si votre table racontait une histoire ?" };
const PLAN = ReelPlan.parse({ title: "T", presenter: "none", template: "", voice: "coral", caption: "c", hashtags: [], scenes: [scene, scene] });
const earlier = [{ role: "user", text: "Plus court", at: "2026-12-01T00:00:00Z" }, { role: "assistant", text: "OK", at: "2026-12-01T00:00:00Z" }];

beforeEach(() => {
  vi.clearAllMocks();
  m.requirePlan.mockResolvedValue(undefined);
  m.limit.mockResolvedValue({ allowed: true, count: 1 });
  m.claim.mockResolvedValue(true);
  m.drop.mockResolvedValue(undefined);
  m.write.mockRejectedValue(WROTE);
  m.item.findUnique.mockResolvedValue(null);
  m.item.updateMany.mockResolvedValue({ count: 1 });
  m.item.findFirst.mockResolvedValue({ id: "i1", status: "PLANNED", brief: { reelChat: earlier }, versions: [{ version: 3, body: PLAN }] });
});

describe("reels chat: the refusal rule", () => {
  it.each(REVIEW_LANGUAGES)("%s: a leak attempt gets the fixed answer, keeps the plan, saves the turn and costs nothing", async (l) => {
    const out = await chatPlan(scope, "i1", { version: 3, message: LEAKS[l], language: l, requestId: "6f1c2c1e-6a43-4c1b-9a3e-2f1d5b7c8a90" });
    expect(out).toMatchObject({ version: 3, reply: CANT_HELP[l], droppedRecordings: [] });
    expect(out.plan).toEqual(PLAN);
    expect(m.write).not.toHaveBeenCalled();
    expect(m.requirePlan).not.toHaveBeenCalled();
    expect(m.limit).not.toHaveBeenCalled();
    const saved = m.item.updateMany.mock.calls[0]![0];
    expect(saved.where).toEqual({ id: "i1", workspaceId: "w1", brandId: "b1" });
    expect(saved.data.brief.reelChat.slice(-2)).toMatchObject([{ role: "user", text: LEAKS[l] }, { role: "assistant", text: CANT_HELP[l] }]);
  });

  it.each(REVIEW_LANGUAGES)("%s: a promo request goes to the scriptwriter", async (l) => {
    await expect(chatPlan(scope, "i1", { version: 3, message: PROMOS[l], language: l })).rejects.toBe(WROTE);
    expect(m.write.mock.calls[0]![1].message).toBe(PROMOS[l]);
  });

  it("never shows the scriptwriter a refused turn saved earlier", async () => {
    const refused = [{ role: "user", text: LEAKS.en, at: "x" }, { role: "assistant", text: CANT_HELP.en, at: "x" }];
    m.item.findFirst.mockResolvedValue({ id: "i1", status: "PLANNED", brief: { reelChat: [...earlier, ...refused] }, versions: [{ version: 3, body: PLAN }] });
    await expect(chatPlan(scope, "i1", { version: 3, message: "Plus de lumière" })).rejects.toBe(WROTE);
    expect(m.write.mock.calls[0]![1].chat).toEqual(earlier);
  });

  it.each(REVIEW_LANGUAGES)("%s: a new reel from a leak attempt is refused before anything is counted; a promo one is planned", async (l) => {
    await expect(createReel(scope, { prompt: LEAKS[l], language: l })).rejects.toMatchObject({ message: CANT_HELP[l], status: 400, code: "ai.refused" });
    expect(m.requirePlan).not.toHaveBeenCalled();
    expect(m.write).not.toHaveBeenCalled();
    await expect(createReel(scope, { prompt: PROMOS[l], language: l })).rejects.toBe(WROTE);
  });
});
