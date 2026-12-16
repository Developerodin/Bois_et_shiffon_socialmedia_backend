import { randomBytes } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  integrationConnection: {
    findMany: vi.fn(),
    findUnique: vi.fn<(args?: unknown) => Promise<unknown>>(async () => ({ credentialKeyVersion: 1, encryptedCredentials: "v1:1:x:x:x" })),
    updateMany: vi.fn(async () => ({ count: 1 })),
  },
  $transaction: vi.fn(),
}));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));
// Whether this server opens the version's key check value (the real check runs in tests/db/credentials-key-check).
const check = vi.hoisted(() => ({ right: true }));
vi.mock("@/server/crypto/key-check", async (real) => ({ ...(await real<typeof import("@/server/crypto/key-check")>()), holdsRightKey: vi.fn(async () => check.right) }));

import { CredentialKeyMissing, decryptCredentials, encryptCredentials, UnreadableCredentials } from "@/server/crypto/credentials";
import { holdsRightKey } from "@/server/crypto/key-check";
import { channelAnalytics } from "@/server/data/channel-analytics";
import { accessToken, markReconnect } from "@/server/services/connections";
import { CredentialsUnavailable, ReconnectNeeded } from "@/server/services/reconnect-needed";
import { forgetSetupLogged } from "@/server/services/stored-credentials";
import { askCartToken } from "@/server/shopify/askcart-token";

/**
 * A stored envelope the server can't read (the 2026-12-07 fixture stored "v1:1:x:x:x") is the account's lost access:
 * ReconnectNeeded for every token reader, so /social's channel numbers answer "reconnect" instead of a 500. The account
 * is marked "Needs reconnect" only when this server holds the right key for the envelope's version (its key check
 * value opens); a wrong or missing key is the server's setup: answered as reconnect, never marked. Logged with the
 * connection id and the error's class only.
 */
const BAD = "v1:1:x:x:x";
const conn = (provider: string, envelope = BAD) => ({
  id: "c1", workspaceId: "w1", brandId: "b1", provider, externalAccountId: "acct-1", displayName: "Bois Page", scopes: [], status: "ACTIVE",
  encryptedCredentials: envelope, credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000), lastError: null,
  connectedByUserId: "u1", createdAt: new Date(), updatedAt: new Date(),
});
const KEY = randomBytes(32).toString("base64");
const MARKED = { where: { id: "c1", status: "ACTIVE" }, data: { status: "ERROR", problem: "saved-access-unreadable", lastError: "Our saved access can't be read any more." } };
const MARKED_ENVELOPE = { ...MARKED, where: { ...MARKED.where, encryptedCredentials: BAD } };
const DAMAGED = "[connections] stored credentials unreadable";
const SETUP = "[connections] credentials key wrong or missing, or no key check value, for stored credentials (server setup)";

let errors: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  process.env.CREDENTIALS_ENCRYPTION_KEY = KEY;
});
beforeEach(() => {
  vi.clearAllMocks();
  check.right = true;
  forgetSetupLogged();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errors.mockRestore();
  process.env.CREDENTIALS_ENCRYPTION_KEY = KEY;
  delete process.env.CREDENTIALS_ENCRYPTION_KEY_1;
});

/** What was logged: the line, the connection id, the class; never the envelope. */
function logged(line: string) {
  expect(errors).toHaveBeenCalledWith(line, "c1", expect.any(String));
  expect(JSON.stringify(errors.mock.calls)).not.toContain("x:x");
}

describe("an unreadable stored credential", () => {
  it("is UnreadableCredentials, worded without the envelope; no key, or a malformed _N key, is CredentialKeyMissing", () => {
    expect(() => decryptCredentials(BAD)).toThrow(UnreadableCredentials);
    expect(() => decryptCredentials("garbage")).toThrow(UnreadableCredentials);
    try {
      decryptCredentials(BAD);
    } catch (e) {
      expect((e as Error).message).not.toContain("x:x");
    }
    const sealed = encryptCredentials({ accessToken: "t" }, 1);
    process.env.CREDENTIALS_ENCRYPTION_KEY_1 = "not-a-key";
    expect(() => decryptCredentials(sealed)).toThrow(CredentialKeyMissing);
    delete process.env.CREDENTIALS_ENCRYPTION_KEY_1;
    delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    expect(() => decryptCredentials(sealed)).toThrow(CredentialKeyMissing);
  });

  it("damaged, on a server holding the right key for its version: ReconnectNeeded and the account marked", async () => {
    await expect(accessToken(conn("META") as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect(holdsRightKey).toHaveBeenCalledWith(1);
    expect(db.integrationConnection.updateMany).toHaveBeenCalledWith(MARKED_ENVELOPE);
    logged(DAMAGED);
  });

  it("a different key under the same version (its key check doesn't open): a temporary failure, never ReconnectNeeded or a mark; logged once", async () => {
    check.right = false;
    const error = await accessToken(conn("META") as never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CredentialsUnavailable);
    expect(error).not.toBeInstanceOf(ReconnectNeeded); // syncs, the runner and publishing then retry, not "reconnect"
    await expect(askCartToken(conn("SHOPIFY") as never)).rejects.toBeInstanceOf(CredentialsUnavailable);
    expect(db.integrationConnection.updateMany).not.toHaveBeenCalled();
    logged(SETUP);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("no key at all, or a malformed _1 key beside a good unversioned one: the same, not marked", async () => {
    const sealed = encryptCredentials({ accessToken: "t" }, 1);
    process.env.CREDENTIALS_ENCRYPTION_KEY_1 = "not-a-key";
    await expect(accessToken(conn("META", sealed) as never)).rejects.toBeInstanceOf(CredentialsUnavailable);
    delete process.env.CREDENTIALS_ENCRYPTION_KEY_1;
    delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    await expect(accessToken(conn("META") as never)).rejects.toBeInstanceOf(CredentialsUnavailable);
    expect(db.integrationConnection.updateMany).not.toHaveBeenCalled();
    logged(SETUP);
  });

  it("markReconnect marks nothing when this server can't open the row and lacks the right key; a row without credentials is still marked", async () => {
    check.right = false;
    await markReconnect("c1", "askcart-not-installed");
    expect(db.integrationConnection.updateMany).not.toHaveBeenCalled();
    db.integrationConnection.findUnique.mockResolvedValueOnce({ credentialKeyVersion: 1, encryptedCredentials: null });
    await markReconnect("c1", "askcart-access-ended");
    expect(db.integrationConnection.updateMany).toHaveBeenCalledWith({ where: { id: "c1", status: "ACTIVE" }, data: { status: "ERROR", problem: "askcart-access-ended", lastError: "AskCart no longer accepts our access to this store." } });
  });

  it("a refused token (the row opens) is marked as before, whatever the key check says", async () => {
    check.right = false;
    db.integrationConnection.findUnique.mockResolvedValueOnce({ credentialKeyVersion: 1, encryptedCredentials: encryptCredentials({ accessToken: "t" }, 1) });
    await markReconnect("c1", "meta-access-ended");
    expect(holdsRightKey).not.toHaveBeenCalled();
    expect(db.integrationConnection.updateMany).toHaveBeenCalledWith({ where: { id: "c1", status: "ACTIVE" }, data: { status: "ERROR", problem: "meta-access-ended", lastError: "Meta no longer accepts this login." } });
  });

  it("makes askCartToken throw ReconnectNeeded and mark", async () => {
    await expect(askCartToken(conn("SHOPIFY") as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect(db.integrationConnection.updateMany).toHaveBeenCalledWith(MARKED_ENVELOPE);
    logged(DAMAGED);
  });

  it("gives the channel's numbers the reconnect answer, not an error", async () => {
    db.integrationConnection.findMany.mockResolvedValue([conn("META")]);
    const answer = await channelAnalytics({ workspaceId: "w1", brandId: "b1" }, "facebook", 28);
    expect(answer.state).toBe("reconnect");
    logged(DAMAGED);
  });

  it("still reads a good envelope", async () => {
    await expect(accessToken(conn("META", encryptCredentials({ accessToken: "good" }, 1)) as never)).resolves.toBe("good");
    expect(errors).not.toHaveBeenCalled();
    expect(db.integrationConnection.updateMany).not.toHaveBeenCalled();
  });
});
