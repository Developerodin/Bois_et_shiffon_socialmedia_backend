import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));

import { GET as connections } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/route";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/start/route";
import { prisma } from "@/server/db/prisma";
import { linkedinConnectScopes, linkedinWasOpen } from "@/server/integrations/linkedin-open";
import { liveFaults } from "@/server/services/our-faults";
import { LINKEDIN_NOT_YET } from "@/shared";

/** Whether LinkedIn can be connected now, asked of a stand-in for its sign-in address: nothing real is called. */
const PAGE = ["w_organization_social", "r_organization_social", "rw_organization_admin"];
const ALL = [...PAGE, "w_member_social", "r_basicprofile"];
const CALLBACK = "https://app.example/api/v1/integrations/linkedin/callback";
const html = (body: string, status = 200) => new Response(`<!DOCTYPE html><html><body>${body}</body></html>`, { status, headers: { "content-type": "text/html" } });
const to = (location: string) => new Response(null, { status: 303, headers: { location } });
/** The page seen on 2026-12-18 for an app without the permission. */
const refused = (error = "invalid_scope_error") => html(`<h3>Bummer, something went wrong.</h3><p id="redirect-uri">${CALLBACK}?error=${error}&amp;error_description=The+requested+permission+scope+is+not+valid&amp;state=x</p>`);
const signIn = () => to("https://www.linkedin.com/uas/login?session_redirect=%2Foauth%2Fv2%2Flogin-success");

let answer: (scopes: string[], url: URL) => Response | Promise<Response>;
const asked = vi.fn(async (raw: string | URL, init?: RequestInit) => {
  const url = new URL(raw);
  void init;
  return answer((url.searchParams.get("scope") ?? "").split(" "), url);
});
const later = async (minutes: number) => {
  vi.setSystemTime(Date.now() + minutes * 60_000);
  // The turn is judged by the database's clock, which a test can't move.
  await prisma.transientEntry.deleteMany({ where: { key: { endsWith: ":turn" } } });
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("LINKEDIN_ENABLED", "true");
  vi.stubEnv("LINKEDIN_CLIENT_ID", "li-client");
  vi.stubEnv("LINKEDIN_CLIENT_SECRET", "li-secret");
  vi.stubEnv("LINKEDIN_REDIRECT_URI", CALLBACK);
  vi.stubGlobal("fetch", asked);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  asked.mockClear();
  answer = signIn;
  await prisma.transientEntry.deleteMany();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("what LinkedIn's answer means", () => {
  it("asks as a real connect does, with a state nobody holds, no cookies and no secret, and follows no redirect by itself", async () => {
    expect(await linkedinConnectScopes()).toEqual(ALL);
    const [raw, init] = asked.mock.calls[0]!;
    const url = new URL(raw);
    expect(url.origin + url.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ response_type: "code", client_id: "li-client", redirect_uri: CALLBACK, scope: ALL.join(" ") });
    expect(url.searchParams.get("state")!.length).toBeGreaterThan(20);
    expect(await prisma.oAuthStateTransaction.count()).toBe(0);
    expect(String(raw)).not.toContain("li-secret");
    expect(init).toEqual({ redirect: "manual", signal: expect.any(AbortSignal) });
  });

  it.each([
    ["its sign-in, by redirect", signIn],
    ["its sign-in, after a step of its own", (_: string[], url: URL) => (url.pathname.startsWith("/oauth/v2/authorization") ? to("/oauth/v2/step") : to("/login?x=1"))],
    ["its sign-in form", () => html('<form><input name="session_key"><input type="password" name="session_password"></form>')],
  ])("open: %s", async (_, said) => {
    answer = said;
    expect(await linkedinConnectScopes()).toEqual(ALL);
  });

  it.each(["invalid_scope_error", "unauthorized_scope_error", "invalid_scope"])("not yet: %s, on its page or as a redirect to us", async (error) => {
    answer = () => refused(error);
    expect(await linkedinConnectScopes()).toBeNull();
    await later(16);
    answer = () => to(`${CALLBACK}?error=${error}&state=x`);
    expect(await linkedinConnectScopes()).toBeNull();
    expect(asked.mock.calls.every(([u]) => new URL(u).hostname === "www.linkedin.com")).toBe(true);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["a timeout", () => Promise.reject(new DOMException("t", "TimeoutError"))],
    ["429", () => html("slow down", 429)],
    ["500", () => html("", 500)],
    ["a page it doesn't know", () => html("Hello")],
    ["a disabled app", () => html('<p class="error__message-text"> The application is disabled</p>')],
    ["another error", () => refused("invalid_request")],
    ["a redirect elsewhere", () => to("https://linkedin.com.evil.example/login")],
    ["its sign-in without https", () => to("http://www.linkedin.com/login")],
    ["redirects without end", () => to("/oauth/v2/step")],
  ])("%s is no answer: closed when there was none, else the last one stays", async (_, said) => {
    answer = said;
    expect(await linkedinConnectScopes()).toBeNull();
    expect(asked.mock.calls.every(([u]) => new URL(u).origin === "https://www.linkedin.com")).toBe(true);
    expect(asked.mock.calls.length).toBeLessThanOrEqual(4);
    expect(console.warn).toHaveBeenCalled();
    await later(16);
    answer = signIn;
    expect(await linkedinConnectScopes()).toEqual(ALL);
    await later(61);
    answer = said;
    expect(await linkedinConnectScopes()).toEqual(ALL);
  });
});

describe("when it asks", () => {
  it("every 15 minutes while closed, every hour once open, and opens and closes by itself", async () => {
    answer = () => refused();
    await linkedinConnectScopes();
    expect(asked).toHaveBeenCalledTimes(2); // the full list, then the Page permissions
    await later(14);
    await linkedinConnectScopes();
    expect(asked).toHaveBeenCalledTimes(2);
    answer = signIn;
    await later(2);
    expect(await linkedinConnectScopes()).toEqual(ALL);
    expect(asked).toHaveBeenCalledTimes(3);
    await later(59);
    await linkedinConnectScopes();
    expect(asked).toHaveBeenCalledTimes(3);
    await later(2);
    answer = () => refused();
    expect(await linkedinConnectScopes()).toBeNull();
  });

  it("one check at a time, and a slow one doesn't hold the page: its answer is there for the next", async () => {
    let release = () => {};
    answer = () => new Promise((done) => { release = () => done(signIn()); });
    const started = performance.now();
    const all = await Promise.all([linkedinConnectScopes(), linkedinConnectScopes(), linkedinConnectScopes()]);
    expect(performance.now() - started).toBeLessThan(2_900);
    expect(all).toEqual([null, null, null]);
    expect(asked).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(async () => expect(await linkedinConnectScopes()).toEqual(ALL));
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("a check that died frees its turn within 30 seconds, and the answer is kept a year", async () => {
    const before = Date.now();
    await linkedinConnectScopes();
    const left = async (turn: boolean) => (await prisma.transientEntry.findMany()).find((e) => e.key.endsWith(":turn") === turn)!.expiresAt.getTime() - before;
    expect(await left(true)).toBeGreaterThan(6_000);
    expect(await left(true)).toBeLessThan(35_000);
    expect(await left(false)).toBeGreaterThan(300 * 86_400_000);
  });

  it("forced open: the Page permissions, LinkedIn never asked; still nothing without keys", async () => {
    answer = () => refused();
    await linkedinConnectScopes();
    asked.mockClear();
    vi.stubEnv("LINKEDIN_ENABLED", "force");
    expect(await linkedinConnectScopes()).toEqual(PAGE);
    expect(await linkedinWasOpen()).toBe(true);
    expect(asked).not.toHaveBeenCalled();
    vi.stubEnv("LINKEDIN_CLIENT_SECRET", "");
    expect(await linkedinConnectScopes()).toBeNull();
    expect(await linkedinWasOpen()).toBe(false);
  });

  it("never while switched off or without keys, whatever it last said", async () => {
    await linkedinConnectScopes();
    asked.mockClear();
    vi.stubEnv("LINKEDIN_ENABLED", "false");
    expect(await linkedinConnectScopes()).toBeNull();
    vi.stubEnv("LINKEDIN_ENABLED", "true");
    vi.stubEnv("LINKEDIN_CLIENT_SECRET", "");
    expect(await linkedinConnectScopes()).toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });

  it("another app or callback on the same database has its own answer", async () => {
    await linkedinConnectScopes();
    vi.stubEnv("LINKEDIN_REDIRECT_URI", "http://localhost:3100/cb");
    answer = () => html('<p class="error__message-text"> The redirect_uri does not match the registered value</p>');
    expect(await linkedinConnectScopes()).toBeNull();
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain("redirect_uri does not match");
    vi.stubEnv("LINKEDIN_REDIRECT_URI", CALLBACK);
    expect(await linkedinConnectScopes()).toEqual(ALL);
    vi.stubEnv("LINKEDIN_CLIENT_ID", "another-app");
    expect(await linkedinConnectScopes()).toBeNull();
  });
});

describe("an answer that stays unclear", () => {
  const told = async () => (await liveFaults()).some((f) => f.text.startsWith("We can't tell whether LinkedIn lets people connect"));
  const times = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await linkedinConnectScopes();
      await later(16);
    }
  };
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  it("is a fault of ours from the fourth in a row; a clear answer between starts the count again", async () => {
    answer = () => html("Hello");
    await times(3);
    expect(await told()).toBe(false);
    answer = () => refused();
    await times(1);
    answer = () => html("Hello");
    await times(3);
    expect(await told()).toBe(false);
    await times(1);
    expect(await told()).toBe(true);
  });

  it("isn't one while connecting stays open", async () => {
    await linkedinConnectScopes();
    await later(61);
    answer = () => html("Hello");
    await times(6);
    expect(await linkedinConnectScopes()).toEqual(ALL);
    expect(await told()).toBe(false);
  });

  it("is logged on one short line", async () => {
    answer = () => to(`${CALLBACK}?error=${encodeURIComponent(`a\nb${"x".repeat(5_000)}`)}`);
    await linkedinConnectScopes();
    const said = vi.mocked(console.warn).mock.calls[0]!.join(" ");
    expect(said).not.toContain("\n");
    expect(said.length).toBeLessThan(300);
  });
});

describe("connecting", () => {
  let params: { params: Promise<never> };
  beforeEach(async () => {
    const n = Math.random().toString(36).slice(2);
    const ws = (await prisma.workspace.create({ data: { name: "W", slug: `w-${n}` } })).id;
    const brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
    const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "integrations.manage"] } });
    who.userId = (await prisma.user.create({ data: { email: `${n}@open.test`, name: "O" } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: who.userId, roleId: role.id } });
    params = { params: Promise.resolve({ workspaceId: ws, brandId: brand } as never) };
  });
  const row = async () => ((await (await connections(new Request("http://x/"), params)).json()) as { providers: { provider: string }[] }).providers.find((p) => p.provider === "LINKEDIN");
  const press = async () => {
    const res = await start(new Request("http://x/", { method: "POST", body: JSON.stringify({ provider: "LINKEDIN" }), headers: { "content-type": "application/json" } }), params);
    return { status: res.status, body: (await res.json()) as { url?: string; detail?: string } };
  };

  it("is listed but refused until LinkedIn opens, with our words and no login started", async () => {
    answer = () => refused();
    expect(await row()).toEqual({ provider: "LINKEDIN", label: "LinkedIn", configured: false, kind: "oauth" });
    expect(await press()).toMatchObject({ status: 409, body: { detail: LINKEDIN_NOT_YET } });
    expect(await prisma.oAuthStateTransaction.count({ where: { userId: who.userId } })).toBe(0);
  });

  it("asks for exactly the list that passed: all of it, or the Page permissions alone", async () => {
    answer = (scopes) => (scopes.includes("w_member_social") ? refused() : signIn());
    expect(await row()).toMatchObject({ configured: true });
    const scope = async () => new URL((await press()).body.url!).searchParams.get("scope");
    expect(await scope()).toBe(PAGE.join(" "));
  });

  it("keeps to the list that passed: it never grows by itself, also after LinkedIn closed for a while", async () => {
    answer = (scopes) => (scopes.includes("w_member_social") ? refused() : signIn());
    expect(await linkedinConnectScopes()).toEqual(PAGE);
    await later(61);
    answer = signIn;
    expect(await linkedinConnectScopes()).toEqual(PAGE);
    await later(61);
    answer = () => refused();
    expect(await linkedinConnectScopes()).toBeNull();
    await later(16);
    answer = signIn;
    expect(await linkedinConnectScopes()).toEqual(PAGE);
  });

  it("never offers a list LinkedIn has just refused, when the second answer is unclear", async () => {
    expect(await linkedinConnectScopes()).toEqual(ALL);
    await later(61);
    answer = (scopes) => (scopes.includes("w_member_social") ? refused() : html("", 500));
    expect(await linkedinConnectScopes()).toBeNull();
    await later(16);
    answer = (scopes) => (scopes.includes("w_member_social") ? refused() : signIn());
    expect(await linkedinConnectScopes()).toEqual(PAGE);
  });
});
