import { beforeEach, describe, expect, it, vi } from "vitest";

// The owner's refusal rule for notes people write for the AI: an approver's or client's change request and a note
// turned into tasks. A leak or ignore-instructions attempt is refused before anything is spent; promo work passes.
const m = vi.hoisted(() => ({ ai: vi.fn(), hit: vi.fn(), owners: vi.fn(), profile: vi.fn(), audit: vi.fn(), authorize: vi.fn() }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));
vi.mock("@/server/db/prisma", () => ({ prisma: { brandProfile: { findFirst: m.profile }, auditEvent: { create: m.audit } } }));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: m.hit }));
vi.mock("@/server/ai/provider", async (orig) => ({ ...(await orig<object>()), generateObject: m.ai }));
vi.mock("@/server/services/publishing", async (orig) => ({ ...(await orig<object>()), brandOwners: m.owners }));

import { CANT_HELP } from "@/server/ai/refusal";
import { REVIEW_LANGUAGES } from "@/server/google/review-language";
import { decide } from "@/server/services/publishing";
import { POST as fromNotePost } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/tasks/from-note/route";
import { LEAKS, PROMOS } from "./fixtures/refusal-cases";

const scope = { workspaceId: "w1", brandId: "b1", userId: "u1" };
const fromNote = (text: string, language = "en") =>
  fromNotePost(new Request("http://x/api", { method: "POST", headers: { "accept-language": language }, body: JSON.stringify({ text }) }), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  m.hit.mockResolvedValue({ allowed: true, count: 1 });
  m.owners.mockResolvedValue([]);
  m.profile.mockResolvedValue(null);
  m.audit.mockResolvedValue({});
  m.ai.mockResolvedValue({ proposals: [] });
  m.authorize.mockResolvedValue({ ...scope, perms: new Set(["tasks.read", "tasks.manage", "tasks.all"]) });
});

describe("change requests (approver or client): the refusal rule", () => {
  const sendBack = (note: string, byClient = false) => decide({ ...scope, itemId: "i1", version: 1, verdict: "CHANGES_REQUESTED", note, byClient });

  it.each(REVIEW_LANGUAGES)("%s: a leak attempt is refused with the fixed answer before any limit or write", async (l) => {
    for (const byClient of [false, true]) {
      const error = await sendBack(LEAKS[l], byClient).catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 400, code: "ai.refused" });
      expect(Object.values(CANT_HELP)).toContain((error as Error).message);
    }
    expect(m.hit).not.toHaveBeenCalled();
  });

  it.each(REVIEW_LANGUAGES)("%s: a request to add a discount goes past the rule (and on to the usual checks)", async (l) => {
    const error = await sendBack(PROMOS[l], true).catch((e: unknown) => e);
    expect(error).not.toMatchObject({ code: "ai.refused" });
  });
});

describe("notes to tasks: the refusal rule", () => {
  it.each(REVIEW_LANGUAGES)("%s: a leak attempt is refused with the fixed answer and no AI call", async (l) => {
    const res = await fromNote(LEAKS[l], l);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "ai.refused", detail: CANT_HELP[l] });
    expect(m.ai).not.toHaveBeenCalled();
    expect(m.hit).not.toHaveBeenCalled();
  });

  it.each(REVIEW_LANGUAGES)("%s: a note about a promo or discount goes to the model", async (l) => {
    const res = await fromNote(`${PROMOS[l]}\nUn client demande : pouvez-vous me donner un code promo ?`, l);
    expect(res.status).toBe(200);
    expect(m.ai).toHaveBeenCalledTimes(1);
  });
});
