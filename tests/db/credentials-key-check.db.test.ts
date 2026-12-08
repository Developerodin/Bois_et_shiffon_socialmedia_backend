import { randomBytes } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptCredentials } from "@/server/crypto/credentials";
import { ensureKeyCheck, forgetKeyVerdicts, holdsRightKey, keyCheckEntry } from "@/server/crypto/key-check";
import { prisma } from "@/server/db/prisma";
import { accessToken } from "@/server/services/connections";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

/**
 * The credentials key check value (key-check.ts) in a real database: written when missing, opened by a server with the
 * right key and not by one with another key under the same version, one value when two servers race to write it, and
 * the mark it guards: a damaged envelope is marked "Needs reconnect" on a right-key server, never on a wrong-key one.
 */
const RIGHT = randomBytes(32).toString("base64");
const WRONG = randomBytes(32).toString("base64");
const V = 7; // a version no other test uses
const entry = keyCheckEntry(V);
let ws = "";
let brand = "";
let user = "";

const asServer = (key: string) => {
  process.env[`CREDENTIALS_ENCRYPTION_KEY_${V}`] = key;
  forgetKeyVerdicts();
};
const stored = () => prisma.transientEntry.findUnique({ where: { key: entry } });
const connection = (envelope: string) =>
  prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "META", externalAccountId: `a${Math.random()}`, displayName: "Page", status: "ACTIVE", scopes: [], connectedByUserId: user, encryptedCredentials: envelope, credentialKeyVersion: V },
  });

let errors: ReturnType<typeof vi.spyOn>;
beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-key-check" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  user = (await prisma.user.create({ data: { email: "owner@key-check.test" } })).id;
});
beforeEach(async () => {
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await prisma.transientEntry.deleteMany({ where: { key: entry } });
  await prisma.integrationConnection.deleteMany({ where: { workspaceId: ws } });
  asServer(RIGHT);
});
afterEach(() => {
  errors.mockRestore();
  delete process.env[`CREDENTIALS_ENCRYPTION_KEY_${V}`];
  forgetKeyVerdicts();
});

describe("the credentials key check value", () => {
  it("is written when missing (on a database with no stored credentials yet) and opened by the same key", async () => {
    expect(await stored()).toBeNull();
    await ensureKeyCheck(V);
    const row = await stored();
    expect(row).not.toBeNull();
    expect(row!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50 * 365 * 86_400_000);
    expect(await holdsRightKey(V)).toBe(true);
  });

  it("is written on first use when startup didn't", async () => {
    expect(await holdsRightKey(V)).toBe(true);
    expect(await stored()).not.toBeNull();
  });

  it("doesn't open with another key under the same version; that server never overwrites it", async () => {
    await ensureKeyCheck(V);
    const before = (await stored())!.value;
    asServer(WRONG);
    await ensureKeyCheck(V);
    expect(await holdsRightKey(V)).toBe(false);
    expect((await stored())!.value).toEqual(before);
  });

  it("isn't written by a server whose key opens none of the envelopes already stored under that version", async () => {
    await connection(encryptCredentials({ accessToken: "t" }, V));
    asServer(WRONG);
    await ensureKeyCheck(V);
    expect(await stored()).toBeNull();
    expect(await holdsRightKey(V)).toBe(false);
    asServer(RIGHT);
    expect(await holdsRightKey(V)).toBe(true);
  });

  it("servers racing to write it leave one value, which they all open", async () => {
    await Promise.all([ensureKeyCheck(V), ensureKeyCheck(V), ensureKeyCheck(V)]);
    expect(await prisma.transientEntry.count({ where: { key: entry } })).toBe(1);
    expect(await holdsRightKey(V)).toBe(true);
  });
});

describe("the mark it guards", () => {
  const damaged = () => {
    const [v, ver, iv, tag, ct] = encryptCredentials({ accessToken: "t" }, V).split(":");
    return [v, ver, iv, tag, ct!.slice(0, -2) + (ct!.endsWith("AA") ? "BB" : "AA")].join(":");
  };

  it("right key, damaged envelope: ReconnectNeeded and the account marked", async () => {
    await ensureKeyCheck(V);
    const c = await connection(damaged());
    await expect(accessToken(c as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("ERROR");
  });

  it("wrong key under the same version: ReconnectNeeded, the account left ACTIVE", async () => {
    await ensureKeyCheck(V);
    const c = await connection(encryptCredentials({ accessToken: "t" }, V));
    asServer(WRONG);
    await expect(accessToken(c as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("ACTIVE");
  });
});
