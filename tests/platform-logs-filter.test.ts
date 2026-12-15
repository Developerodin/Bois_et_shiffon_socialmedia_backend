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
    expect(safeError("Error: 401 from https://user:pw@api.example.com/v1/invite/abc?access_token=zzz now")).toBe("Error: 401 from https://api.example.com/… now");
    expect(safeError("bad key sk-proj-abc123 and Authorization: Bearer eyJabc.def access_token=zzz")).toBe("bad key sk-… and Authorization: Bearer … access_token=…");
    expect(safeError(`${"x".repeat(500)}`)).toHaveLength(200);
  });

  it("leaves out the middle of a database error, which prints the values", () => {
    expect(safeError('PrismaError:\nInvalid call {\n  caption: "a customer text"\n}\n\nArgument `x` is missing.')).toBe("PrismaError: … Argument `x` is missing.");
  });

  it("names an e-mail without its subject, which can hold a sign-in code", () => {
    const about = (subject: string, ref: string | null = null) => emailAbout({ subject, ref });
    expect(about("482913 is your Espanda sign-in code")).toBe("code");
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
