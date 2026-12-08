import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn() }));

import { accountErrorResponse } from "@/server/api/workspace-route";
import { AccountFlowError } from "@/server/services/accounts";

describe("accountErrorResponse", () => {
  it("a throw without extra keeps today's exact JSON", async () => {
    const res = accountErrorResponse(new AccountFlowError("Member not found", 404))!;
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ type: "https://api.brandpilot/errors/account", title: "Request failed", status: 404, detail: "Member not found" });
  });

  it("adds the code and the body fields", async () => {
    const res = accountErrorResponse(new AccountFlowError("Nope", 403, { code: "member.selfRole", body: { memberId: "m1" } }))!;
    expect(await res.json()).toEqual({ type: "https://api.brandpilot/errors/account", title: "Request failed", status: 403, detail: "Nope", code: "member.selfRole", memberId: "m1" });
  });

  it("body keys never overwrite the problem's own fields", async () => {
    const res = accountErrorResponse(new AccountFlowError("Real", 409, { code: "invitation.notResendable", body: { status: 200, detail: "fake", code: "x", type: "t", title: "T" } }))!;
    expect(await res.json()).toEqual({ type: "https://api.brandpilot/errors/account", title: "Request failed", status: 409, detail: "Real", code: "invitation.notResendable" });
  });
});
