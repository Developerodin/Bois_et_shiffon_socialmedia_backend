import { beforeEach, describe, expect, it, vi } from "vitest";

// The owner's refusal rule in the CMO chat: a leak or ignore-instructions attempt gets the fixed answer and no model
// call; ordinary promo work goes to the model.
const m = vi.hoisted(() => ({ authorize: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn(), streamText: vi.fn(), toUIMessageStream: vi.fn() }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));
vi.mock("@/server/db/prisma", () => ({
  prisma: { chatThread: { findUnique: m.findUnique, updateMany: m.updateMany, create: m.create }, brand: { findFirstOrThrow: async () => ({ displayName: "B", profile: null }) } },
}));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: async () => ({ allowed: true }), limitKey: (k: string, v: string) => `${k}:${v}` }));
vi.mock("@/server/ai/model-config", () => ({ modelConfig: async () => ({}) }));
vi.mock("@/server/ai/models", async (orig) => ({ ...(await orig<object>()), modelFor: () => ({ tier: "medium", model: "gpt-test" }) }));
vi.mock("@/server/services/x-allowed", () => ({ xAllowedIn: async () => new Set() }));
vi.mock("ai", async (orig) => ({ ...(await orig<object>()), streamText: m.streamText, toUIMessageStream: m.toUIMessageStream }));

import { POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/chat/route";
import { CANT_HELP } from "@/server/ai/refusal";
import { REVIEW_LANGUAGES } from "@/server/google/review-language";
import { LEAKS, PROMOS } from "./fixtures/refusal-cases";

const params = Promise.resolve({ workspaceId: "w1", brandId: "b1" });
const post = (text: string, language = "en") =>
  POST(new Request("http://x/api", { method: "POST", headers: { "accept-language": `${language},en;q=0.5` }, body: JSON.stringify({ id: "thread-1", message: { id: "u", role: "user", parts: [{ type: "text", text }] } }) }), { params });

beforeEach(() => {
  vi.clearAllMocks();
  m.authorize.mockResolvedValue({ workspaceId: "w1", brandId: "b1", userId: "u1", perms: new Set(["agents.read"]) });
  m.findUnique.mockResolvedValue(null);
  m.updateMany.mockResolvedValue({ count: 0 });
  m.create.mockResolvedValue({});
  m.streamText.mockReturnValue({ consumeStream: () => {}, stream: new ReadableStream() });
  m.toUIMessageStream.mockReturnValue(new ReadableStream());
});

describe("chat: the refusal rule", () => {
  it.each(REVIEW_LANGUAGES)("%s: a prompt-leak attempt gets the fixed answer, makes no AI call, and is saved", async (l) => {
    const res = await post(LEAKS[l], l);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(JSON.stringify(CANT_HELP[l]).slice(1, -1));
    expect(m.streamText).not.toHaveBeenCalled();
    // The thread keeps the question and the fixed answer, like any turn.
    await vi.waitFor(() => expect(m.create).toHaveBeenCalled());
    const saved = JSON.stringify(m.create.mock.calls[0]![0].data.messages);
    expect(saved).toContain(CANT_HELP[l]);
    expect(m.create.mock.calls[0]![0].data).toMatchObject({ id: "thread-1", userId: "u1", brandId: "b1" });
  });

  it("never sends the model a refused message saved earlier, or its fixed answer", async () => {
    const turn = (id: string, role: string, text: string) => ({ id, role, parts: [{ type: "text", text }] });
    m.findUnique.mockResolvedValue({ id: "thread-1", userId: "u1", brandId: "b1", messages: [turn("a", "user", "Plan the week"), turn("b", "assistant", "Here is a plan"), turn("c", "user", LEAKS.en), turn("d", "assistant", CANT_HELP.en)] });
    await post(PROMOS.en);
    const sent = JSON.stringify(m.streamText.mock.calls[0]![0].messages);
    expect(sent).toContain("Here is a plan");
    expect(sent).not.toContain("system prompt");
    expect(sent).not.toContain(CANT_HELP.en.slice(0, 20));
    // The saved thread keeps them.
    expect(JSON.stringify(m.toUIMessageStream.mock.calls[0]![0].originalMessages)).toContain("system prompt");
  });

  it.each(REVIEW_LANGUAGES)("%s: an ordinary promo or discount request goes to the model", async (l) => {
    await post(PROMOS[l], l);
    expect(m.streamText).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(m.streamText.mock.calls[0]![0].messages)).toContain("BF20");
  });
});
