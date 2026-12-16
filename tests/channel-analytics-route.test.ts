import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: vi.fn(async () => ({ workspaceId: "w1", brandId: "b1" })) }));
vi.mock("@/server/data/channel-analytics", async (orig) => ({
  ...(await orig<object>()),
  channelAnalytics: vi.fn(async (_scope: unknown, channel: string, days: number) => ({ channel, days, state: "not_connected" })),
}));

import { channelAnalytics } from "@/server/data/channel-analytics";
import { ProviderError } from "@/server/integrations/providers";
import { CredentialsUnavailable } from "@/server/services/reconnect-needed";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/insights/channel/route";

const call = (q: string) => GET(new Request(`http://x/insights/channel?${q}`), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) });

describe("insights/channel route", () => {
  it.each([["pinterest", "pinterest"], ["threads", "threads"], ["meta", "facebook"], ["instagram", "instagram"]])("accepts channel=%s", async (q, channel) => {
    const res = await call(`channel=${q}&days=7`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ channel, days: 7 });
  });

  it.each(["channel=tiktok", "channel=threads&days=31", "channel=pinterest&days=0", "channel=pinterest&days=1.5", "days=7"])("refuses %s", async (q) => {
    expect((await call(q)).status).toBe(422);
  });

  it("answers 503 (try again), not 500, when this server can't read the account's stored access", async () => {
    vi.mocked(channelAnalytics).mockRejectedValueOnce(new CredentialsUnavailable("credentials-key"));
    const res = await call("channel=instagram&days=7");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: 503, detail: "The account's access can't be read right now. Try again later." });
  });

  it("answers 502 (try again) when the account's access couldn't be renewed just now", async () => {
    vi.mocked(channelAnalytics).mockRejectedValueOnce(new ProviderError("The account's access couldn't be renewed just now"));
    const res = await call("channel=instagram&days=7");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ detail: "The platform didn't answer. Try again in a minute." });
  });
});
