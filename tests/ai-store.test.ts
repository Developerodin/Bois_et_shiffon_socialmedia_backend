import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
vi.mock("@/server/ai/model-config", () => ({ modelConfig: async () => ({ models: new Map(), tiers: {} }) }));
import { callOpenAi } from "@/server/ai/provider";

afterEach(() => vi.unstubAllGlobals());

/** The body callOpenAi sends for `workflowId`. */
async function sent(workflowId: string) {
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "{\"ok\":true}" }] }] }));
  vi.stubGlobal("fetch", fetch);
  const ctx = { workspaceId: "w1", brandId: "b1", workflowId, promptVersion: "1" };
  await callOpenAi(ctx, { schema: z.object({ ok: z.boolean() }), schemaName: "t", system: "s", prompt: "p" }, "gpt-test", null);
  return JSON.parse(String(fetch.mock.calls[0]![1].body)) as { store?: boolean };
}

describe("OpenAI store", () => {
  it("customer-data workflows ask OpenAI not to store the response", async () => {
    expect((await sent("customers.review")).store).toBe(false);
    expect((await sent("crm.summary")).store).toBe(false);
  });

  it("other workflows send no store field, as before", async () => {
    expect(await sent("content.caption")).not.toHaveProperty("store");
  });
});
