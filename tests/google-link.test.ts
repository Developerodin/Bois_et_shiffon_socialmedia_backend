import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertGoogleLinkMatches } from "@/server/auth/google-link";

const m = vi.hoisted(() => ({ user: vi.fn() }));
vi.mock("@/server/db/prisma", () => ({ prisma: { user: { findUnique: m.user } } }));

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const link = (claims: object | null) =>
  assertGoogleLinkMatches({ provider: "google", userId: "u1", id_token: claims ? `${b64({ alg: "none" })}.${b64(claims)}.` : null });

describe("assertGoogleLinkMatches", () => {
  beforeEach(() => m.user.mockReset().mockResolvedValue({ email: "Owner@Example.com" }));

  it("links when the stored and Google emails differ only in case or surrounding spaces", async () => {
    await expect(link({ email: "owner@example.com", email_verified: true })).resolves.toBeUndefined();
    await expect(link({ email: " OWNER@EXAMPLE.COM ", email_verified: true })).resolves.toBeUndefined();
    m.user.mockResolvedValue({ email: "owner@example.com" });
    await expect(link({ email: "Owner@Example.com", email_verified: true })).resolves.toBeUndefined();
  });

  it("refuses another email, an unverified email, a missing token or a missing user", async () => {
    await expect(link({ email: "attacker@example.com", email_verified: true })).rejects.toThrow();
    await expect(link({ email: "owner@example.com", email_verified: false })).rejects.toThrow();
    await expect(link({ email: "owner@example.com" })).rejects.toThrow();
    await expect(link(null)).rejects.toThrow();
    m.user.mockResolvedValue(null);
    await expect(link({ email: "owner@example.com", email_verified: true })).rejects.toThrow();
  });

  it("ignores other providers", async () => {
    await expect(assertGoogleLinkMatches({ provider: "phone", userId: "u1" })).resolves.toBeUndefined();
    expect(m.user).not.toHaveBeenCalled();
  });
});
