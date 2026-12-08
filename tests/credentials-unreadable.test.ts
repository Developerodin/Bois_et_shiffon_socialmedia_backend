import { randomBytes } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  integrationConnection: { findMany: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
  $transaction: vi.fn(),
}));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));

import { decryptCredentials, encryptCredentials, UnreadableCredentials } from "@/server/crypto/credentials";
import { channelAnalytics } from "@/server/data/channel-analytics";
import { accessToken } from "@/server/services/connections";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { askCartToken } from "@/server/shopify/askcart-token";

/**
 * A stored envelope the server can't read (the 2026-12-07 fixture stored "v1:1:x:x:x") is the account's lost access:
 * ReconnectNeeded for every token reader, so /social's channel numbers answer "reconnect" instead of a 500. Logged
 * with the connection id and the error's class only; the row is not marked.
 */
const BAD = "v1:1:x:x:x";
const conn = (provider: string, envelope = BAD) => ({
  id: "c1", workspaceId: "w1", brandId: "b1", provider, externalAccountId: "acct-1", displayName: "Bois Page", scopes: [], status: "ACTIVE",
  encryptedCredentials: envelope, credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000), lastError: null,
  connectedByUserId: "u1", createdAt: new Date(), updatedAt: new Date(),
});

let errors: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  process.env.CREDENTIALS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});
beforeEach(() => {
  vi.clearAllMocks();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

/** What was logged: the line, the connection id, the class; never the envelope. */
function logged() {
  expect(errors).toHaveBeenCalledTimes(1);
  expect(errors).toHaveBeenCalledWith("[connections] stored credentials unreadable", "c1", expect.any(String));
  expect(JSON.stringify(errors.mock.calls)).not.toContain("x:x");
}

describe("an unreadable stored credential", () => {
  it("is UnreadableCredentials, worded without the envelope; a missing key is a setup error instead", () => {
    expect(() => decryptCredentials(BAD)).toThrow(UnreadableCredentials);
    expect(() => decryptCredentials("garbage")).toThrow(UnreadableCredentials);
    try {
      decryptCredentials(BAD);
    } catch (e) {
      expect((e as Error).message).not.toContain("x:x");
    }
    const sealed = encryptCredentials({ accessToken: "t" }, 1);
    const key = process.env.CREDENTIALS_ENCRYPTION_KEY;
    delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    try {
      expect(() => decryptCredentials(sealed)).toThrow(/missing or not 32 bytes/);
      expect(() => decryptCredentials(sealed)).not.toThrow(UnreadableCredentials);
    } finally {
      process.env.CREDENTIALS_ENCRYPTION_KEY = key;
    }
  });

  it("makes accessToken throw ReconnectNeeded without marking the account", async () => {
    await expect(accessToken(conn("META") as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect(db.integrationConnection.updateMany).not.toHaveBeenCalled();
    logged();
  });

  it("makes askCartToken throw ReconnectNeeded", async () => {
    await expect(askCartToken(conn("SHOPIFY") as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    logged();
  });

  it("gives the channel's numbers the reconnect answer, not an error", async () => {
    db.integrationConnection.findMany.mockResolvedValue([conn("META")]);
    const answer = await channelAnalytics({ workspaceId: "w1", brandId: "b1" }, "facebook", 28);
    expect(answer.state).toBe("reconnect");
    logged();
  });

  it("still reads a good envelope", async () => {
    await expect(accessToken(conn("META", encryptCredentials({ accessToken: "good" }, 1)) as never)).resolves.toBe("good");
    expect(errors).not.toHaveBeenCalled();
  });
});
