import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { addMember, settingsWorkspace } from "./settings-helpers";

/** scripts/platform-admin.ts as it is run, against the test database (this process's DATABASE_URL). */
function run(...args: string[]) {
  try {
    return { code: 0, out: execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "--conditions=react-server", "scripts/platform-admin.ts", ...args], { encoding: "utf8", stdio: "pipe" }) };
  } catch (e) {
    const { status, stdout, stderr } = e as { status: number; stdout: string; stderr: string };
    return { code: status, out: stdout + stderr };
  }
}
const user = (email: string) => prisma.user.findUniqueOrThrow({ where: { email } });

let w: Awaited<ReturnType<typeof settingsWorkspace>>;
beforeAll(async () => {
  w = await settingsWorkspace("w-script");
  await addMember(w.ws, w.roles, "member@x.test", "member");
  await prisma.user.create({ data: { email: "free@x.test", status: "ACTIVE" } });
});

describe("platform-admin script", () => {
  it("grant refuses an account that is in a workspace, whatever else is asked", async () => {
    for (const extra of [[], ["--force"]]) {
      const { code, out } = run("grant", "member@x.test", ...extra);
      expect(code).toBe(1);
      expect(out).toContain("member@x.test is in 1 workspace");
    }
    expect((await user("member@x.test")).isPlatformAdmin).toBe(false);
    expect(await prisma.auditEvent.count({ where: { action: "platform.admin_granted" } })).toBe(0);
  }, 60_000);

  it("grant takes an account in no workspace, and records it", async () => {
    expect(run("grant", "free@x.test")).toMatchObject({ code: 0 });
    expect((await user("free@x.test")).isPlatformAdmin).toBe(true);
    expect(await prisma.auditEvent.count({ where: { action: "platform.admin_granted" } })).toBe(1);
  }, 60_000);

  it("list shows how many workspaces each admin is in", async () => {
    await prisma.user.update({ where: { email: "member@x.test" }, data: { isPlatformAdmin: true } }); // made an admin before the rule
    const { out } = run("list");
    expect(out).toContain("free@x.test: no workspaces");
    expect(out).toContain("member@x.test: in 1 workspace");
  }, 60_000);

  it("revoke still works for an admin who is in a workspace", async () => {
    expect(run("revoke", "member@x.test")).toMatchObject({ code: 0 });
    expect((await user("member@x.test")).isPlatformAdmin).toBe(false);
  }, 60_000);

  it("create says where the new admin lands", () => {
    const { code, out } = run("create", "new-admin@x.test");
    expect(code).toBe(0);
    expect(out).toContain("Sign in at /login; you land in the admin console.");
  }, 60_000);
});
