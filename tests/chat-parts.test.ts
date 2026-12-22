import { beforeEach, describe, expect, it, vi } from "vitest";

// The chat route takes text parts only: a file part with a URL would be downloaded on our server, on every turn.
const m = vi.hoisted(() => ({ authorize: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), streamText: vi.fn(), toUIMessageStream: vi.fn() }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));
vi.mock("@/server/db/prisma", () => ({
  prisma: { chatThread: { findFirst: m.findFirst, findUnique: m.findUnique }, brand: { findFirstOrThrow: async () => ({ displayName: "B", profile: null }) } },
}));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: async () => ({ allowed: true }), limitKey: (k: string, v: string) => `${k}:${v}` }));
vi.mock("@/server/ai/model-config", () => ({ modelConfig: async () => ({}) }));
vi.mock("@/server/ai/models", async (orig) => ({ ...(await orig<object>()), modelFor: () => ({ tier: "medium", model: "gpt-test" }) }));
vi.mock("ai", async (orig) => ({
  ...(await orig<object>()),
  streamText: m.streamText,
  toUIMessageStream: m.toUIMessageStream,
  createUIMessageStreamResponse: () => new Response(null),
}));

import { GET, POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/chat/route";
import { ChatBody } from "@/server/chat/prompt";

const params = Promise.resolve({ workspaceId: "w1", brandId: "b1" });
const URL_PART = { type: "file", mediaType: "text/plain", url: "https://attacker.example/2gb.bin" };
const text = (t: string) => ({ type: "text", text: t });
const post = (message: unknown) => POST(new Request("http://x/api", { method: "POST", body: JSON.stringify({ id: "thread-1", message }) }), { params });

beforeEach(() => {
  m.authorize.mockResolvedValue({ workspaceId: "w1", brandId: "b1", userId: "u1", perms: new Set(["agents.read"]) });
  m.findUnique.mockResolvedValue(null);
  m.streamText.mockReset().mockReturnValue({ consumeStream: () => {}, stream: new ReadableStream() });
  m.toUIMessageStream.mockReset().mockReturnValue(new ReadableStream());
});

describe("chat message parts", () => {
  it("refuses a file part with a URL, and never calls the model", async () => {
    const res = await post({ id: "u", role: "user", parts: [URL_PART, text("hi")] });
    expect(res.status).toBe(422);
    expect(m.streamText).not.toHaveBeenCalled();
    expect(ChatBody.safeParse({ id: "thread-123", message: { role: "user", parts: [{ type: "file", mediaType: "image/png", url: "data:image/png;base64,AAAA" }] } }).success).toBe(false);
  });

  it("refuses an oversized message", async () => {
    expect((await post({ id: "u", role: "user", parts: [text("x".repeat(25_000))] })).status).toBe(422);
    expect(m.streamText).not.toHaveBeenCalled();
  });

  it("keeps only type and text of a text part, and drops the client's metadata", () => {
    const parsed = ChatBody.parse({ id: "thread-123", message: { id: "u", role: "user", metadata: { page: "evil" }, parts: [{ ...text("hi"), providerMetadata: { openai: { x: 1 } } }] } });
    expect(parsed.message).toEqual({ id: "u", role: "user", parts: [text("hi")] });
  });

  it("doesn't replay a file part saved in an older thread, to the model or into the saved thread", async () => {
    const old = { id: "a", role: "user", parts: [URL_PART, text("old question")] };
    m.findUnique.mockResolvedValue({ id: "thread-1", userId: "u1", brandId: "b1", messages: [old, { id: "b", role: "assistant", parts: [text("old answer")] }] });
    await post({ id: "u", role: "user", parts: [text("And now?")] });
    const call = m.streamText.mock.calls[0]![0];
    const model = JSON.stringify(call.messages);
    expect(model).not.toContain("attacker.example");
    expect(model).toContain("old question");
    expect(JSON.stringify(m.toUIMessageStream.mock.calls[0]![0].originalMessages)).not.toContain("attacker.example");
    // And the SDK is never left to fetch a URL on our server.
    expect(await call.experimental_download([{ url: new URL(URL_PART.url), isUrlSupportedByModel: false }])).toEqual([null]);
  });

  it("doesn't return a saved file part to the app", async () => {
    m.findFirst.mockResolvedValue({ id: "t1", messages: [{ id: "a", role: "user", parts: [URL_PART, text("hi")] }] });
    const { thread } = await (await GET(new Request("http://x/api"), { params })).json();
    expect(thread.messages[0].parts).toEqual([text("hi")]);
  });
});
