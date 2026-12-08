import { randomBytes } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  integrationConnection: { findMany: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
  $transaction: vi.fn(),
}));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));

import { CredentialKeyMissing, decryptCredentials, encryptCredentials, heldKeyVersions, UnreadableCredentials } from "@/server/crypto/credentials";
import { channelAnalytics } from "@/server/data/channel-analytics";
import { accessToken, markReconnect } from "@/server/services/connections";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { askCartToken } from "@/server/shopify/askcart-token";

/**
 * A stored envelope the server can't read (the 2026-12-07 fixture stored "v1:1:x:x:x") is the account's lost access:
 * ReconnectNeeded for every token reader, so /social's channel numbers answer "reconnect" instead of a 500. The account
 * is marked "Needs reconnect" only when this server holds the envelope's key version and decryption still fails; with no
 * key for it, it's the server's setup: answered as reconnect, never marked. Logged with the connection id and the
 * error's class only.
 */
const BAD = "v1:1:x:x:x";
const conn = (provider: string, envelope = BAD) => ({
  id: "c1", workspaceId: "w1", brandId: "b1", provider, externalAccountId: "acct-1", displayName: "Bois Page", scopes: [], status: "ACTIVE",
  encryptedCredentials: envelope, credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000), lastError: null,
  connectedByUserId: "u1", createdAt: new Date(), updatedAt: new Date(),
});
const KEY = randomBytes(32).toString("base64");
const MARKED = { where: { id: "c1", status: "ACTIVE" }, data: { status: "ERROR", lastError: "The saved access can't be read. Reconnect Bois Page." } };

let errors: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  process.env.CREDENTIALS_ENCRYPTION_KEY = KEY;
});
beforeEach(() => {
  vi.clearAllMocks();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errors.mockRestore();
  process.env.CREDENTIALS_ENCRYPTION_KEY = KEY;
  delete process.env.CREDENTIALS_ENCRYPTION_KEY_1;
  delete process.env.CREDENTIALS_ENCRYPTION_KEY_2;
});

/** What was logged: the line, the connection id, the class; never the envelope. */
function logged(line = "[connections] stored credentials unreadable") {
  expect(errors).toHaveBeenCalledTimes(1);
  expect(errors).toHaveBeenCalledWith(line, "c1", expect.any(String));
  expect(JSON.stringify(errors.mock.calls)).not.toContain("x:x");
}

/** This server holds only CREDENTIALS_ENCRYPTION_KEY_<version> (no unversioned fallback). */
function onlyKeyVersion(version: number) {
  delete process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env[`CREDENTIALS_ENCRYPTION_KEY_${version}`] = KEY;
}

describe("an unreadable stored credential", () => {
  it("is UnreadableCredentials, worded without the envelope; a missing key is CredentialKeyMissing instead", () => {
    expect(() => decryptCredentials(BAD)).toThrow(UnreadableCredentials);
    expect(() => decryptCredentials("garbage")).toThrow(UnreadableCredentials);
    try {
      decryptCredentials(BAD);
    } catch (e) {
      expect((e as Error).message).not.toContain("x:x");
    }
    const sealed = encryptCredentials({ accessToken: "t" }, 1);
    delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    expect(() => decryptCredentials(sealed)).toThrow(CredentialKeyMissing);
  });

  it("damaged under a key version the server holds: accessToken throws ReconnectNeeded and marks the account", async () => {
    await expect(accessToken(conn("META") as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect(db.integrationConnection.updateMany).toHaveBeenCalledTimes(1);
    expect(db.integrationConnection.updateMany).toHaveBeenCalledWith(MARKED);
    logged();
  });

  it("only its own version's key held (no fallback): still marked, the version in the write's filter", async () => {
    onlyKeyVersion(1);
    await expect(accessToken(conn("META") as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect(db.integrationConnection.updateMany).toHaveBeenCalledWith({
      ...MARKED,
      where: { ...MARKED.where, OR: [{ encryptedCredentials: null }, { credentialKeyVersion: { in: [1] } }] },
    });
    logged();
  });

  it("no key for the envelope's version (server setup): ReconnectNeeded, logged, never marked", async () => {
    onlyKeyVersion(2);
    await expect(accessToken(conn("META") as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect(db.integrationConnection.updateMany).not.toHaveBeenCalled();
    logged("[connections] no credential key for stored credentials (server setup)");
  });

  it("no key at all: the same, not marked", async () => {
    delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    await expect(accessToken(conn("META") as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect(db.integrationConnection.updateMany).not.toHaveBeenCalled();
    logged("[connections] no credential key for stored credentials (server setup)");
  });

  it("markReconnect from a caller on a server without the row's key version marks nothing (the filter excludes it)", async () => {
    onlyKeyVersion(2);
    expect(heldKeyVersions()).toEqual([2]);
    await markReconnect("c1", "Access expired. Reconnect Bois Page.");
    expect(db.integrationConnection.updateMany).toHaveBeenCalledWith({
      where: { id: "c1", status: "ACTIVE", OR: [{ encryptedCredentials: null }, { credentialKeyVersion: { in: [2] } }] },
      data: { status: "ERROR", lastError: "Access expired. Reconnect Bois Page." },
    });
  });

  it("makes askCartToken throw ReconnectNeeded and mark", async () => {
    await expect(askCartToken(conn("SHOPIFY") as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect(db.integrationConnection.updateMany).toHaveBeenCalledWith(MARKED);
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
    expect(db.integrationConnection.updateMany).not.toHaveBeenCalled();
  });
});
