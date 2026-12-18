// Shapes from LinkedIn's 202611 docs, not recorded from a real login.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDERS, PROVIDER_SLUGS, ProviderError } from "@/server/integrations/providers";
import { listProviders, sentBackProblem, startConnect } from "@/server/services/connections";

const SCOPES = "w_organization_social r_organization_social rw_organization_admin w_member_social r_basicprofile";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const acl = (id: number, role = "ADMINISTRATOR", more: object = {}) => ({ role, state: "APPROVED", organization: `urn:li:organization:${id}`, ...more });

let calls: { url: URL; init?: RequestInit }[];
/** LinkedIn's token, then the roles page by page (a page but the last has a `next` link), then the names. */
function linkedin({ pages, token = {}, names }: { pages: object[][]; token?: object; names?: (ids: string[]) => unknown }) {
  calls = [];
  let page = 0;
  vi.stubGlobal("fetch", vi.fn(async (raw: string, init?: RequestInit) => {
    const url = new URL(raw);
    calls.push({ url, init });
    if (url.pathname === "/oauth/v2/accessToken") return json({ access_token: "li-secret", expires_in: 5_184_000, scope: SCOPES.replaceAll(" ", ","), refresh_token: "li-refresh", ...token });
    if (url.pathname === "/rest/organizationAcls") {
      const elements = pages[page++] ?? [];
      return json({ elements, paging: { links: page < pages.length ? [{ rel: "next", href: "https://evil.example/steal" }] : [] } });
    }
    if (url.pathname === "/rest/organizationsLookup") {
      const ids = /List\((.*)\)/.exec(url.searchParams.get("ids")!)![1]!.split(",");
      return json(names ? names(ids) : { results: Object.fromEntries(ids.map((id) => [id, { localizedName: `Shop ${id}`, vanityName: `shop-${id}` }])) });
    }
    return json({}, 404);
  }));
}
const exchange = () => PROVIDERS.LINKEDIN.exchange({ code: "c", clientId: "id", secret: "s", redirectUri: "https://app/cb" });
const asked = (path: string) => calls.filter((c) => c.url.pathname === path);

beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("LinkedIn login", () => {
  it("asks for every scope, separated by spaces", () => {
    const url = new URL(PROVIDERS.LINKEDIN.authorizeUrl({ clientId: "id", redirectUri: "https://app/cb", state: "st", scope: PROVIDERS.LINKEDIN.scopes.join(",") }));
    expect(url.origin + url.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(Object.fromEntries(url.searchParams)).toEqual({ response_type: "code", client_id: "id", redirect_uri: "https://app/cb", state: "st", scope: SCOPES });
    expect(PROVIDER_SLUGS.linkedin).toBe("LINKEDIN");
  });

  it("connects one account per Page, once whatever the roles, with the login's 60 days and no refresh token or person", async () => {
    linkedin({ pages: [[acl(1), acl(1, "CONTENT_ADMINISTRATOR"), acl(2, "CONTENT_ADMIN"), acl(3, "DIRECT_SPONSORED_CONTENT_POSTER")]] });
    const pages = await exchange();
    expect(pages.map((p) => [p.externalAccountId, p.displayName, p.detail])).toEqual([["1", "Shop 1", "shop-1"], ["2", "Shop 2", "shop-2"], ["3", "Shop 3", "shop-3"]]);
    for (const p of pages) {
      expect(p.credentials).toEqual({ accessToken: "li-secret" });
      expect(Math.round((p.tokenExpiresAt!.getTime() - Date.now()) / 86_400_000)).toBe(60);
      expect(p.scopes).toEqual(SCOPES.split(" "));
    }
    const h = new Headers(asked("/rest/organizationAcls")[0]!.init!.headers);
    expect([h.get("authorization"), h.get("linkedin-version"), h.get("x-restli-protocol-version")]).toEqual(["Bearer li-secret", "202611", "2.0.0"]);
    expect(calls).toHaveLength(3);
  });

  it("leaves out roles that can't post, invitations not accepted, and what isn't a company; reads organizationTarget too", async () => {
    linkedin({ pages: [[acl(1, "ANALYST"), acl(2, "ADMINISTRATOR", { state: "REQUESTED" }), { role: "ADMINISTRATOR", state: "APPROVED", organization: "urn:li:organizationBrand:9" }, { role: "ADMINISTRATOR", state: "APPROVED", organizationTarget: "urn:li:organization:4" }]] });
    expect((await exchange()).map((p) => p.externalAccountId)).toEqual(["4"]);
  });

  it("reads every page by its start, never the address LinkedIn gives, and the names fifty at a time", async () => {
    linkedin({ pages: [Array.from({ length: 100 }, (_, i) => acl(i + 1)), [acl(101)]] });
    expect(await exchange()).toHaveLength(101);
    expect(asked("/rest/organizationAcls").map((c) => c.url.searchParams.get("start"))).toEqual(["0", "100"]);
    expect(asked("/rest/organizationsLookup")).toHaveLength(3);
    expect(new Set(calls.map((c) => c.url.host))).toEqual(new Set(["www.linkedin.com", "api.linkedin.com"]));
  });

  it("stops after 20 pages when LinkedIn always says there is more", async () => {
    linkedin({ pages: Array.from({ length: 40 }, (_, i) => [acl(i + 1)]) });
    expect(await exchange()).toHaveLength(20);
  });

  it("takes names without a `results` wrapper, and a Page LinkedIn doesn't name by its number", async () => {
    linkedin({ pages: [[acl(1), acl(2)]], names: () => ({ 1: { localizedName: "Oak" } }) });
    expect((await exchange()).map((p) => p.displayName)).toEqual(["Oak", "LinkedIn Page 2"]);
  });

  it("no Page it can post to, or a needed permission not given: says which, and connects nothing", async () => {
    linkedin({ pages: [[acl(1, "ANALYST")]] });
    await expect(exchange()).rejects.toMatchObject({ connect: "connect-no-linkedin-page" });
    linkedin({ pages: [[acl(1)]], token: { scope: "r_basicprofile,w_organization_social" } });
    await expect(exchange()).rejects.toMatchObject({ connect: "connect-permission-missing" });
    expect(calls).toHaveLength(1);
    linkedin({ pages: [[acl(1)]], token: { scope: undefined, expires_in: undefined } }); // says neither: taken as asked, 60 days
    expect(await exchange()).toHaveLength(1);
  });

  it("a refused code is an error without the token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "invalid_request" }, 400)));
    await expect(exchange()).rejects.toBeInstanceOf(ProviderError);
  });

  it("a refusal keeps LinkedIn's own reason for the log", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("accessToken") ? json({ access_token: "li-secret" }) : json({ status: 403, code: "ACCESS_DENIED", message: "Not enough permissions to access: organizationAcls" }, 403))));
    await expect(exchange()).rejects.toThrow("403 Not enough permissions to access: organizationAcls");
  });

  it("sent back: a cancel is a cancel, a scope our app lacks is ours", () => {
    for (const e of ["user_cancelled_login", "user_cancelled_authorize", "access_denied"]) expect(sentBackProblem(e)).toBe("connect-cancelled");
    for (const e of ["invalid_scope_error", "unauthorized_scope_error", "invalid_scope"]) expect(sentBackProblem(e)).toBe("ours");
  });

  it("always listed; connecting only when it is on and LinkedIn is open, and never started while off", async () => {
    vi.stubEnv("LINKEDIN_CLIENT_ID", "id");
    vi.stubEnv("LINKEDIN_CLIENT_SECRET", "s");
    vi.stubEnv("LINKEDIN_REDIRECT_URI", "https://app/cb");
    const entry = (open?: boolean) => listProviders(open).find((p) => p.provider === "LINKEDIN");
    expect(entry(true)).toEqual({ provider: "LINKEDIN", label: "LinkedIn", configured: false, kind: "oauth" });
    await expect(startConnect({ workspaceId: "w", brandId: "b", userId: "u", provider: "LINKEDIN" })).rejects.toThrow("LinkedIn isn't switched on on this server.");
    vi.stubEnv("LINKEDIN_ENABLED", "true");
    expect(entry()?.configured).toBe(false);
    expect(entry(true)).toEqual({ provider: "LINKEDIN", label: "LinkedIn", configured: true, kind: "oauth" });
  });
});
