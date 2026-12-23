import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));

const TOKEN = "EAAB-secret-token";
type Sent = { url: string; init: RequestInit };
let sent: Sent[];
const answers = (...replies: [number, unknown, Record<string, string>?][]) => {
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    const [status, body, headers] = replies.shift() ?? [500, {}];
    return Response.json(body, { status, headers });
  }));
};
const row = (id: string) => ({ ad_id: id, ad_name: `Ad ${id}`, adset_name: "S", spend: "1", impressions: "1", clicks: "1", account_currency: "EUR" });
const list = (...ids: string[]) => [[200, { data: ids.map(row) }], [200, { data: ids.map((id) => ({ id, creative: { id: `7${id}` } })) }]] as [number, unknown][];
const item = (code: number, body: unknown) => ({ code, body: JSON.stringify(body) });
const read = async () => (await import("@/server/data/meta-ads")).fetchAdCreatives(TOKEN, "1", "111", { from: "2026-11-01", to: "2026-11-30" }, Date.now() + 60_000);
let logs: ReturnType<typeof vi.spyOn>[];

beforeEach(() => {
  vi.resetModules();
  logs = [vi.spyOn(console, "warn").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ad pictures in one batch", () => {
  it("asks every creative in one POST, with its size and the token only in the body, and leaves out a refused or timed-out one", async () => {
    answers(...list("1", "2", "3"), [200, [item(200, { body: "One" }), item(400, { error: { code: 100 } }), null]]);
    const r = await read();
    expect(r).toMatchObject({ looks: true, ads: [{ text: "One" }, { text: null }, { text: null }] });
    expect(sent).toHaveLength(3);
    const form = new URLSearchParams(String(sent[2].init.body));
    expect([sent[2].init.method, form.get("access_token"), form.has("method")]).toEqual(["POST", TOKEN, false]);
    const asked = JSON.parse(form.get("batch")!) as { method: string; relative_url: string }[];
    expect(asked.map((a) => [a.method, a.relative_url.split("?")[0]])).toEqual([["GET", "71"], ["GET", "72"], ["GET", "73"]]);
    expect(asked.every((a) => new URLSearchParams(a.relative_url.split("?")[1]).get("thumbnail_width") === "480")).toBe(true);
    expect(sent.map((s) => s.url).join()).not.toContain(TOKEN);
  });
  it("a lost login or a spent allowance inside the batch is an error, not a missing picture", async () => {
    answers(...list("1", "2"), [200, [item(200, { body: "One" }), item(400, { error: { code: 190 } })]]);
    await expect(read()).rejects.toMatchObject({ reason: "reconnect" });
    answers(...list("1"), [200, [item(400, { error: { code: 17 } })]]);
    await expect(read()).rejects.toMatchObject({ reason: "rate_limited" });
  });
  it("logs how many were left out, with Meta's code only", async () => {
    answers(...list("1", "2", "3"), [200, [item(200, { body: "One" }), null, item(400, { error: { code: 100, message: `bad ${TOKEN}` } })]]);
    await read();
    expect(logs[0].mock.calls).toEqual([["[meta-ads] creatives left out", 2, 100]]);
  });
  it("doesn't ask one by one for what the whole batch was refused by permission", async () => {
    answers(...list("1", "2"), [200, [item(403, { error: { code: 200 } }), item(403, { error: { code: 200 } })]]);
    expect(await read()).toMatchObject({ looks: false, ads: [{ spend: "1", picture: null }, { spend: "1" }] });
    expect(sent).toHaveLength(3);
  });
  it("reads one by one when the batch brings nothing", async () => {
    answers(...list("1"), [200, [null]], [200, { body: "Alone" }]);
    expect(await read()).toMatchObject({ looks: true, ads: [{ text: "Alone" }] });
  });
});

it("says once that Meta answered with a newer version, without the header's text", async () => {
  const old = { "x-ad-api-version-warning": `use v99 ${TOKEN}` };
  answers([200, { data: [row("1")] }, old], [200, { data: [] }, old]);
  await read();
  expect(logs[0].mock.calls).toEqual([["[meta-ads] version warning: raise META_GRAPH_VERSION"]]);
});

it.each([
  ["a refused item", [{ code: 400, body: JSON.stringify({ error: { message: `bad ${TOKEN}` } }) }]],
  ["a timed-out item", [null]],
  ["an object, not a list", { error: { message: `bad ${TOKEN}` } }],
  ["an unreadable body", [{ code: 200, body: `<html>${TOKEN}` }]],
])("a pasted token's check answered with %s says Meta didn't answer, and logs no token", async (_name, answer) => {
  vi.stubEnv("META_APP_ID", "1");
  vi.stubEnv("META_APP_SECRET", "s");
  answers([200, answer]);
  const { checkSystemToken, SYSTEM_TOKEN_MESSAGES } = await import("@/server/integrations/meta-ads-token");
  await expect(checkSystemToken(TOKEN)).rejects.toMatchObject({ status: 502, message: SYSTEM_TOKEN_MESSAGES.unreachable });
  expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toContain(TOKEN);
  vi.unstubAllEnvs();
});
