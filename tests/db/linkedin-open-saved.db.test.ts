import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { linkedinConnectScopes } from "@/server/integrations/linkedin-open";
import { liveFaults } from "@/server/services/our-faults";

/** What a check of LinkedIn's sign-in leaves behind: the saved permission list and the fault on Health. Nothing real is called. */
const PAGE = ["w_organization_social", "r_organization_social", "rw_organization_admin"];
const ALL = [...PAGE, "w_member_social", "r_basicprofile"];
const CALLBACK = "https://app.example/api/v1/integrations/linkedin/callback";
const signIn = () => new Response(null, { status: 303, headers: { location: "https://www.linkedin.com/uas/login?x=1" } });
const refused = () => new Response(null, { status: 303, headers: { location: `${CALLBACK}?error=invalid_scope_error&state=x` } });
const unclear = () => new Response("", { status: 500 });
let answer: () => Response;
const asked = vi.fn(async (raw: string) => (void raw, answer()));
const later = async (minutes: number) => {
  vi.setSystemTime(Date.now() + minutes * 60_000);
  await prisma.transientEntry.deleteMany({ where: { key: { endsWith: ":turn" } } });
};
const faults = async () => (await liveFaults()).length;
const unclearFor = async (times: number) => {
  answer = unclear;
  for (let i = 0; i < times; i++) {
    await linkedinConnectScopes();
    await later(16);
  }
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const [k, v] of Object.entries({ ENABLED: "true", CLIENT_ID: "li-client", CLIENT_SECRET: "li-secret", REDIRECT_URI: CALLBACK })) vi.stubEnv(`LINKEDIN_${k}`, v);
  vi.stubGlobal("fetch", asked);
  for (const m of ["warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  asked.mockClear();
  await prisma.transientEntry.deleteMany();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("force and the saved list", () => {
  it("asks for the list that last passed, and leaves it as it was", async () => {
    answer = signIn;
    expect(await linkedinConnectScopes()).toEqual(ALL);
    const saved = () => prisma.transientEntry.findMany({ where: { key: { startsWith: "linkedin-open:" }, NOT: { key: { endsWith: ":turn" } } } });
    const before = await saved();
    vi.stubEnv("LINKEDIN_ENABLED", "force");
    expect(await linkedinConnectScopes()).toEqual(ALL);
    expect(await saved()).toEqual(before);
  });

  it("with none passed yet it keeps the Page permissions, so going back to true doesn't ask for more", async () => {
    vi.stubEnv("LINKEDIN_ENABLED", "force");
    expect(await linkedinConnectScopes()).toEqual(PAGE);
    expect(asked).not.toHaveBeenCalled();
    vi.stubEnv("LINKEDIN_ENABLED", "true");
    answer = signIn;
    expect(await linkedinConnectScopes()).toEqual(PAGE);
  });
});

describe("the fault on Health", () => {
  it.each([["open", signIn], ["not approved yet", refused]])("ends with a clear answer: %s", async (_n, said) => {
    await unclearFor(12);
    expect(await faults()).toBe(1);
    answer = said;
    await linkedinConnectScopes();
    expect(await faults()).toBe(0);
  });

  it("a developer's machine neither raises it nor ends the live site's", async () => {
    vi.stubEnv("NODE_ENV", "development");
    await unclearFor(12);
    expect(await faults()).toBe(0);
    vi.stubEnv("NODE_ENV", "production");
    await unclearFor(12);
    expect(await faults()).toBe(1);
    vi.stubEnv("NODE_ENV", "development");
    answer = signIn;
    await linkedinConnectScopes();
    expect(await faults()).toBe(1);
  });
});
