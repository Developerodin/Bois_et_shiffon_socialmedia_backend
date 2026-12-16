import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/usage/fx", () => ({ usdInrRate: async () => null }));

import { LOG_COUNT_MAX, type AdminLogsResponse } from "@/shared";
import { GET as logsRoute } from "@/app/api/v1/admin/logs/route";
import { prisma } from "@/server/db/prisma";
import { settingsWorkspace } from "./settings-helpers";

const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
const read = async (q: string) => {
  const res = await logsRoute(new Request(`http://x/api/v1/admin/logs?${q}`));
  expect(res.status).toBe(200);
  const text = await res.text();
  // Whatever the filter: nothing a payload, a subject or a body holds is ever in the answer.
  for (const secret of ["PAYLOAD", "BODY", "482913", "Reset your password", "TOKEN", "idem-key"]) expect(text).not.toContain(secret);
  return JSON.parse(text) as AdminLogsResponse;
};
const views = () => prisma.auditEvent.count({ where: { action: "platform.workspace_viewed" } });

let admin = "";
let ws = "";
let person = "";
beforeAll(async () => {
  admin = (await prisma.user.create({ data: { email: "logs-admin@x.test", status: "ACTIVE", isPlatformAdmin: true } })).id;
  const w = await settingsWorkspace("w-logs");
  ws = w.ws;
  person = w.owner.id;
  const payload = { text: "PAYLOAD" };
  await prisma.job.createMany({
    data: [
      { workspaceId: ws, brandId: w.brandId, type: "data.sync", payload, status: "DEAD_LETTER", attempts: 4, maxAttempts: 3, lastError: "refused: customer words https://x.test/a?k=TOKEN", idempotencyKey: "idem-key", createdAt: ago(2) },
      { workspaceId: ws, type: "reel.render", payload, status: "COMPLETED", attempts: 1, createdAt: ago(3) },
      { type: "email.send", payload, status: "PENDING", attempts: 1, lastError: "Error: Email send failed: 421 later", createdAt: ago(1) },
      { type: "fx.sync", payload, status: "COMPLETED", createdAt: ago(40) },
    ],
  });
  await prisma.emailOutbox.createMany({
    data: [
      { to: "Ann@x.test", subject: "Reset your password", text: "BODY", html: "BODY", status: "FAILED", attempts: 2, error: "550 see https://mail.test/help?t=TOKEN", createdAt: ago(1) },
      { to: "bob@x.test", subject: "482913 is your Bois & Chiffons sign-in code", text: "BODY", status: "SENT", attempts: 1, sentAt: ago(2), createdAt: ago(2) },
      { to: "", subject: "Your weekly digest", text: "[digest]", ref: "digest:d", status: "SENT", createdAt: ago(3) },
    ],
  });
});
beforeEach(async () => {
  who.userId = admin;
  await prisma.auditEvent.deleteMany();
});

describe("the Jobs log", () => {
  it("lists jobs newest first, holding back a workspace's error but not one that belongs to none", async () => {
    const l = await read("log=jobs");
    expect(l.rows).toMatchObject([
      { job: "email.send", workspace: null, status: "PENDING", error: "Error: Email send failed: 421 later", textHidden: false },
      { job: "data.sync", workspaceId: ws, workspace: "W", brand: "Project B", status: "DEAD_LETTER", tries: 3, maxTries: 3, error: null, textHidden: true },
      { job: "reel.render", status: "COMPLETED", error: null, textHidden: false },
    ]);
    expect(l.total).toBe(3);
    expect(await views()).toBe(0);
  });

  it.each(["ws", "workspaceId"])("shows a workspace's errors once %s picks it, and records the opening", async (param) => {
    const l = await read(`log=jobs&${param}=${ws}`);
    expect(l.rows.map((r) => [r.job, r.error])).toEqual([["data.sync", "refused: customer words https://x.test/…"], ["reel.render", null]]);
    expect(await views()).toBe(1);
  });

  it("narrows by status and period", async () => {
    expect((await read("log=jobs&status=DEAD_LETTER")).rows.map((r) => r.job)).toEqual(["data.sync"]);
    expect((await read("log=jobs&days=all")).total).toBe(4);
  });
});

describe("the E-mail log", () => {
  it("says what each e-mail is and how it went, never its subject or body", async () => {
    const l = await read("log=email");
    expect(l.rows).toMatchObject([
      { to: "Ann@x.test", about: "password-reset", status: "FAILED", tries: 2, error: "550 see https://mail.test/…" },
      { to: "bob@x.test", about: "code", status: "SENT", error: null },
      { to: null, about: "digest", status: "SENT" },
    ]);
    expect(Object.keys(l.rows[0]!).sort()).toEqual(["about", "at", "brand", "brandId", "error", "id", "sentAt", "status", "to", "tries", "userId", "who", "workspace", "workspaceId"]);
  });

  it("finds an address whatever its case, and narrows by status", async () => {
    expect((await read("log=email&who=ann")).rows.map((r) => r.to)).toEqual(["Ann@x.test"]);
    expect((await read("log=email&status=SENT")).total).toBe(2);
  });

  it.each(["ws", "workspaceId"])("doesn't exist for one workspace (%s)", async (param) => {
    expect((await read(`log=email&${param}=${ws}`)).kind).toBe("audit");
  });
});

it.each(["who=a%00", "ws=%00", "log=email&who=%00", "before=8640000000000000~a", `log=email&who=${"a".repeat(5000)}`])("takes odd values without failing: %s", async (q) => {
  await read(q);
});

describe("the audit log's count", () => {
  it("stops at the limit and says so", async () => {
    const rows = (n: number) => Array.from({ length: n }, () => ({ action: "content.created", actorUserId: person, entityType: "X", entityId: "x", metadata: { text: "PAYLOAD" } }));
    await prisma.auditEvent.createMany({ data: rows(LOG_COUNT_MAX) });
    expect(await read("days=all")).toMatchObject({ total: LOG_COUNT_MAX, capped: false });
    await prisma.auditEvent.createMany({ data: rows(1) });
    expect(await read("days=all")).toMatchObject({ total: LOG_COUNT_MAX, capped: true });
  });
});
