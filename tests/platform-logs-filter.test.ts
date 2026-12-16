import { beforeEach, describe, expect, it, vi } from "vitest";
import { emailAbout, platformLogs, safeError, type LogKind } from "@/server/services/platform-admin";

const m = vi.hoisted(() => ({ audit: vi.fn(), runs: vi.fn(), events: vi.fn(), calls: vi.fn(), none: vi.fn(), count: vi.fn() }));
vi.mock("@/server/db/prisma", () => ({
  prisma: {
    auditEvent: { findMany: m.audit, count: m.count },
    agentRun: { findMany: m.runs, count: m.count },
    agentEvent: { findMany: m.events, count: m.count },
    aiWorkflowRun: { findMany: m.calls, count: m.count },
    user: { findMany: m.none },
    brand: { findMany: m.none },
    workspace: { findMany: m.none },
  },
}));

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset().mockResolvedValue([]));
  m.count.mockResolvedValue(0);
});
const where = (source: keyof typeof m) => m[source].mock.calls[0][0].where;

describe("platformLogs filters every tab by person", () => {
  it.each<[LogKind, keyof typeof m, object]>([
    ["audit", "audit", { actorUserId: { in: ["u1"] } }],
    ["runs", "runs", { triggeredByUserId: { in: ["u1"] } }],
    ["events", "events", { run: { triggeredByUserId: { in: ["u1"] } } }],
    ["calls", "calls", { userId: { in: ["u1"] } }],
  ])("%s", async (kind, source, filter) => {
    await platformLogs({ kind, actorIds: ["u1"], workspaceId: "w1" });
    const w = where(source);
    expect(w.AND?.[0] ?? w).toEqual(expect.objectContaining({ workspaceId: "w1", ...filter }));
  });
});

describe("what the Jobs and E-mail logs make of a stored text", () => {
  it("cuts an error short, without keys or what follows an address", () => {
    expect(safeError(null)).toBeNull();
    expect(safeError("Error: 401 from https://user:pw@api.example.com/v1/invite/abc?access_token=zzz now")).toBe("Error: 401 from https://… now");
    expect(safeError("bad key sk-proj-abc123 and Authorization: Bearer eyJabc.def access_token=zzz")).toBe("bad key … and Authorization: … access_token=…");
    expect(safeError("word ".repeat(500))).toHaveLength(200);
  });

  it.each([
    "400 Malformed access token EAAGm0PX4ZCpsBAKabc",
    "Malformed access token Zq8rTbNwLk",
    "refresh_token=Zq8rTbNwLk",
    "client_secret=Zq8rTbNwLk",
    "api_key=Zq8rTbNwLk",
    '{"hf_secret":"Zq8rTbNwLk"}',
    '{"body":"{\\"access_token\\":\\"Zq8rTbNwLk\\"}"}',
    'password: "Zq8r TbNwLk"',
    "apiKey: Zq8rTbNwLk",
    "token: Bearer eyJhbGciOi.Zq8rTbNwLk",
    "Authorization: Basic Zq8rTbNwLk",
    "Authorization: Zq8rTbNwLk",
    "refused shpat_Zq8rTbNwLk",
    "refused AIzaZq8rTbNwLk",
    "refused EAAZq8rTbNwLk",
    "refused GOCSPX-Zq8rTbNwLk",
    "refused AKIAZq8rTbNwLk",
    "refused sk_live_Zq8rTbNwLk",
    "refused Zq8rTbNwLkZq8rTbNwLkZq8rTbNwLkZq8r",
    "refused Zq8r/TbNw+Lk9Zq8r/TbNw+Lk9Zq8r/TbNw+Lk==",
    "postgresql://user:Zq8rTbNwLk@host/db refused",
    "postgresql://user:Zq/8r?TbNwLk@host/db refused",
    "https://user:Zq8rTbNwLk",
    "redis://default:Zq8rTbNwLk@cache:6379",
    "GET /invite/Zq8rTbNwLk failed",
    "GET /reset/Zq8rTbNwLk failed",
    "GET /reset-password/Zq8rTbNwLk failed",
    "GET /callback?state=Zq8rTbNwLk failed",
  ])("lets no secret through: %s", (stored) => {
    expect(safeError(stored)).not.toMatch(/Zq|8r|TbN|wLk|9Zq/);
  });

  it.each([
    '554 5.7.1 Message refused, Subject: 482913 is your Bois & Chiffons sign-in code',
    'Error: Email send failed: 554 "482913 is your Bois & Chiffons sign-in code" looks like spam',
  ])("never shows a sign-in code a mail server quotes: %s", (stored) => {
    expect(safeError(stored)).not.toContain("482913");
    expect(safeError(stored)).toContain("554");
  });

  it.each([
    "550 5.1.1 The email account that you tried to reach does not exist",
    "Error: Email send failed: 421 4.7.0 Try again later",
    "(#190) The access token has expired. Reconnect the account.",
    "Unsupported parameter: 'max_tokens' is not supported with this model",
    "connect ECONNREFUSED 10.0.0.12:5432",
    "Job cmb1x2y3z0001abcdefghijkl timed out after 240 s",
    "Invalid API key provided",
  ])("leaves an ordinary error as it is: %s", (stored) => {
    expect(safeError(stored)).toBe(stored);
  });

  it("says what OpenAI answered when its answer spans lines", () => {
    expect(safeError('AiProviderError: OpenAI 400: {\n  "error": {\n    "message": "Unsupported parameter.",\n    "code": null\n  }\n}')).toBe("AiProviderError: OpenAI 400: Unsupported parameter.");
  });

  it("leaves out the middle of a database error, which prints the values", () => {
    expect(safeError('PrismaError:\nInvalid call {\n  caption: "a customer text"\n}\n\nArgument `x` is missing.')).toBe("PrismaError: … Argument `x` is missing.");
  });

  it("names an e-mail without its subject, which can hold a sign-in code", () => {
    const about = (subject: string, ref: string | null = null) => emailAbout({ subject, ref });
    expect(about("482913 is your Bois & Chiffons sign-in code")).toBe("code");
    expect(about("You're invited to Lisbon Ceramics")).toBe("invitation");
    expect(about("Reset your password")).toBe("password-reset");
    expect(about("Your weekly digest", "digest:d1")).toBe("digest");
    expect(about("Anything else")).toBe("other");
  });
});

describe("platformLogs keyset paging", () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `a${String(99 - i).padStart(3, "0")}`, createdAt: new Date(1000 - i), workspaceId: null, brandId: null, actorUserId: null, action: "x" }));

  it("reads after the cursor, newest first, and counts matches up to the limit", async () => {
    m.audit.mockResolvedValue(rows(51));
    m.count.mockResolvedValue(1234);
    const before = { at: new Date(2000), id: "a500" };
    const l = await platformLogs({ kind: "audit", days: 7, before });
    expect(where("audit").AND[1]).toEqual({ OR: [{ createdAt: { lt: before.at } }, { createdAt: before.at, id: { lt: "a500" } }] });
    expect(+where("audit").AND[0].createdAt.gte).toBeGreaterThan(Date.now() - 7.01 * 86_400_000);
    expect(m.audit.mock.calls[0][0].orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(l).toMatchObject({ total: 1000, capped: true, hasMore: true, next: `${1000 - 49}~a050` });
    expect(l.rows).toHaveLength(50);
  });

  it("the Agent Log pages by its rising id", async () => {
    await platformLogs({ kind: "events", before: { at: new Date(0), id: "77" } });
    expect(where("events")).toMatchObject({ id: { lt: 77 } });
  });

  it("no next cursor on the last page", async () => {
    m.audit.mockResolvedValue(rows(3));
    expect((await platformLogs({ kind: "audit" })).next).toBeUndefined();
  });
});
