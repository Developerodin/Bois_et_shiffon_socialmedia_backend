import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDERS, PROVIDER_SLUGS, ProviderError } from "@/server/integrations/providers";

afterEach(() => vi.unstubAllGlobals());

const UPLOAD = "https://www.googleapis.com/auth/youtube.upload";
const READ = "https://www.googleapis.com/auth/youtube.readonly";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Google's token answer, then channels.list. */
function google(scope: string, channels: { id: string; snippet: { title: string } }[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "at", refresh_token: "rt", expires_in: 3599, scope });
    if (url.startsWith("https://www.googleapis.com/youtube/v3/channels")) return json({ items: channels });
    return json({}, 404);
  }));
  return calls;
}
const exchange = () => PROVIDERS.YOUTUBE.exchange({ code: "c", clientId: "id", secret: "s", redirectUri: "https://app/cb" });

describe("YouTube connect", () => {
  it("asks Google for upload and read only, offline, with consent, without the account's other grants", () => {
    const url = new URL(PROVIDERS.YOUTUBE.authorizeUrl({ clientId: "id", redirectUri: "https://app/cb", state: "st", scope: PROVIDERS.YOUTUBE.scopes.join(",") }));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")).toBe(`${UPLOAD} ${READ}`);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("include_granted_scopes")).toBeNull();
    expect(PROVIDERS.YOUTUBE.envId).toBe("GOOGLE_CLIENT_ID");
    expect(PROVIDER_SLUGS.youtube).toBe("YOUTUBE");
  });

  it("makes one connection per channel the login owns, sharing the tokens", async () => {
    const calls = google(`${UPLOAD} ${READ}`, [{ id: "UC1", snippet: { title: "Bois" } }, { id: "UC2", snippet: { title: "Bois Kids" } }]);
    const accounts = await exchange();
    expect(accounts.map((a) => [a.externalAccountId, a.displayName])).toEqual([["UC1", "Bois"], ["UC2", "Bois Kids"]]);
    expect(accounts[0].credentials).toEqual({ accessToken: "at", refreshToken: "rt" });
    expect(accounts[0].tokenExpiresAt).toBeInstanceOf(Date);
    // The token rides in a header, never the URL.
    const list = calls.find((c) => c.url.includes("/channels"))!;
    expect(list.url).not.toContain("at");
    expect(new Headers(list.init?.headers).get("authorization")).toBe("Bearer at");
  });

  it("refuses a consent where upload or read was unticked", async () => {
    google(READ, [{ id: "UC1", snippet: { title: "Bois" } }]);
    await expect(exchange()).rejects.toThrow(/allow YouTube to upload/i);
    google(UPLOAD, [{ id: "UC1", snippet: { title: "Bois" } }]);
    await expect(exchange()).rejects.toThrow(ProviderError);
  });

  it("says so when the Google account has no YouTube channel", async () => {
    google(`${UPLOAD} ${READ}`, []);
    await expect(exchange()).rejects.toThrow(/no YouTube channel/);
  });

  it("refreshes with Google's refresh token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ access_token: "new", expires_in: 3599 })));
    const r = await PROVIDERS.YOUTUBE.refresh!({ credentials: { accessToken: "old", refreshToken: "rt" }, clientId: "id", secret: "s" });
    expect(r.credentials).toEqual({ accessToken: "new", refreshToken: "rt" });
  });
});
