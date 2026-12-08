import { randomBytes } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptCredentials } from "@/server/crypto/credentials";
import { forgetKeyVerdicts, holdsRightKey, keyCheckEntry, writeKeyCheck } from "@/server/crypto/key-check";
import { prisma } from "@/server/db/prisma";
import { runCatalogSync } from "@/server/catalog/sync";
import { accessToken, markReconnect } from "@/server/services/connections";
import { CredentialsUnavailable, ReconnectNeeded } from "@/server/services/reconnect-needed";

/**
 * The credentials key check value (key-check.ts) in a real database. Only the one-off script writes it (writeKeyCheck,
 * scripts/credentials-key-check.ts): it writes for the current version, refuses a key that opens none of the stored
 * envelopes, and refuses an existing value unless replace. A server only reads it: without it nothing is marked, and a
 * wrong-key server's read is a temporary failure (CredentialsUnavailable), not "reconnect", for the connection and the
 * catalogue alike.
 */
const RIGHT = randomBytes(32).toString("base64");
const WRONG = randomBytes(32).toString("base64");
const V = 7; // a version no other test uses
const entry = keyCheckEntry(V);
let ws = "";
const brand = "kc-a";
let user = "";

const asServer = (key: string) => {
  process.env[`CREDENTIALS_ENCRYPTION_KEY_${V}`] = key;
  process.env.CREDENTIALS_KEY_VERSION = String(V);
  forgetKeyVerdicts();
};
const stored = () => prisma.transientEntry.findUnique({ where: { key: entry } });
const connection = (envelope: string, provider: "META" | "SHOPIFY" = "META", externalAccountId = `a${Math.random()}`) =>
  prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider, externalAccountId, displayName: "Page", status: "ACTIVE", scopes: [], connectedByUserId: user, encryptedCredentials: envelope, credentialKeyVersion: V },
  });
const status = async (id: string) => (await prisma.integrationConnection.findUniqueOrThrow({ where: { id } })).status;

let errors: ReturnType<typeof vi.spyOn>;
let keyVersion: string | undefined;
beforeAll(async () => {
  keyVersion = process.env.CREDENTIALS_KEY_VERSION;
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-key-check" } })).id;
  await prisma.brand.create({ data: { id: brand, workspaceId: ws, slug: brand, displayName: "B" } });
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, websiteUrl: "https://kc-a.test", timeZone: "UTC" } });
  user = (await prisma.user.create({ data: { email: "owner@key-check.test" } })).id;
});
beforeEach(async () => {
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await prisma.transientEntry.deleteMany({ where: { key: entry } });
  await prisma.integrationConnection.deleteMany({ where: { workspaceId: ws } });
  asServer(RIGHT);
});
afterEach(() => {
  errors.mockRestore();
  vi.restoreAllMocks();
  delete process.env[`CREDENTIALS_ENCRYPTION_KEY_${V}`];
  if (keyVersion === undefined) delete process.env.CREDENTIALS_KEY_VERSION;
  else process.env.CREDENTIALS_KEY_VERSION = keyVersion;
  forgetKeyVerdicts();
});

describe("the one-off script's write", () => {
  it("writes the current version's value when missing (a permanent row), which the same key then opens", async () => {
    expect(await writeKeyCheck()).toMatchObject({ version: V, result: "written" });
    expect((await stored())!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50 * 365 * 86_400_000);
    expect(await holdsRightKey(V)).toBe(true);
  });

  it("refuses a key that opens none of the stored envelopes of that version", async () => {
    await connection(encryptCredentials({ accessToken: "t" }, V));
    asServer(WRONG);
    expect(await writeKeyCheck()).toMatchObject({ result: "wrong_key", opened: 0, tried: 1 });
    expect(await stored()).toBeNull();
  });

  it("refuses a key that opens only some of the newest envelopes (mixed keys or damage) unless force", async () => {
    for (let i = 0; i < 3; i++) await connection(encryptCredentials({ accessToken: "t" }, V));
    asServer(WRONG);
    await connection(encryptCredentials({ accessToken: "t" }, V));
    asServer(RIGHT);
    expect(await writeKeyCheck()).toMatchObject({ result: "not_all", opened: 3, tried: 4 });
    expect(await stored()).toBeNull();
    expect(await writeKeyCheck({ force: true })).toMatchObject({ result: "written", opened: 3, tried: 4 });
    expect(await holdsRightKey(V)).toBe(true);
  });

  it("refuses an existing value unless replace; replace overwrites it", async () => {
    await writeKeyCheck();
    const before = (await stored())!.value;
    expect(await writeKeyCheck()).toMatchObject({ result: "exists" });
    expect((await stored())!.value).toEqual(before);
    expect(await writeKeyCheck({ replace: true })).toMatchObject({ result: "replaced" });
    expect((await stored())!.value).not.toEqual(before);
    expect(await holdsRightKey(V)).toBe(true);
  });

  it("two runs at once leave one value, which opens", async () => {
    const results = await Promise.all([writeKeyCheck(), writeKeyCheck(), writeKeyCheck()]);
    expect(results.filter((r) => r.result === "written")).toHaveLength(1);
    expect(await prisma.transientEntry.count({ where: { key: entry } })).toBe(1);
    expect(await holdsRightKey(V)).toBe(true);
  });
});

describe("a server only reads it", () => {
  it("never writes it: without a value nothing holds the right key, and no row appears", async () => {
    expect(await holdsRightKey(V)).toBe(false);
    expect(await stored()).toBeNull();
  });

  it("a mixed-key database (the review's case) doesn't arm a server whose key opens only some envelopes", async () => {
    for (let i = 0; i < 4; i++) await connection(encryptCredentials({ accessToken: "t" }, V));
    asServer(WRONG);
    const own = await connection(encryptCredentials({ accessToken: "t" }, V)); // the wrong server's own new account
    const other = (await prisma.integrationConnection.findFirst({ where: { workspaceId: ws, id: { not: own.id } } }))!;
    await expect(accessToken(other as never)).rejects.toBeInstanceOf(CredentialsUnavailable);
    expect(await stored()).toBeNull();
    expect(await status(other.id)).toBe("ACTIVE");
  });

  it("caches a missing value for 5 minutes, then reads again", async () => {
    const t = Date.now();
    expect(await holdsRightKey(V, t)).toBe(false);
    await writeKeyCheck();
    expect(await holdsRightKey(V, t + 60_000)).toBe(false);
    expect(await holdsRightKey(V, t + 5 * 60_000 + 1)).toBe(true);
  });
});

describe("the mark it guards", () => {
  const damaged = () => {
    const [v, ver, iv, tag, ct] = encryptCredentials({ accessToken: "t" }, V).split(":");
    return [v, ver, iv, tag, ct!.slice(0, -2) + (ct!.endsWith("AA") ? "BB" : "AA")].join(":");
  };

  it("right key (value written), damaged envelope: ReconnectNeeded and the account marked", async () => {
    await writeKeyCheck();
    const c = await connection(damaged());
    await expect(accessToken(c as never)).rejects.toBeInstanceOf(ReconnectNeeded);
    expect(await status(c.id)).toBe("ERROR");
  });

  it("right key but no value written yet: a temporary failure, not marked", async () => {
    const c = await connection(damaged());
    await expect(accessToken(c as never)).rejects.toBeInstanceOf(CredentialsUnavailable);
    expect(await status(c.id)).toBe("ACTIVE");
  });

  it("wrong key under the same version: CredentialsUnavailable (never a ReconnectNeeded), the account left ACTIVE", async () => {
    await writeKeyCheck();
    const c = await connection(encryptCredentials({ accessToken: "t" }, V));
    asServer(WRONG);
    const error = await accessToken(c as never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CredentialsUnavailable);
    expect(error).not.toBeInstanceOf(ReconnectNeeded);
    expect(await status(c.id)).toBe("ACTIVE");
  });

  it("a reconnect saved after the failed read isn't marked", async () => {
    await writeKeyCheck();
    const old = damaged();
    const c = await connection(old);
    await prisma.integrationConnection.update({ where: { id: c.id }, data: { encryptedCredentials: encryptCredentials({ accessToken: "new" }, V) } });
    await markReconnect(c.id, "The saved access can't be read. Reconnect Page.", old);
    expect(await status(c.id)).toBe("ACTIVE");
  });

  it("a wrong-key catalogue sync records an ordinary failure, not Shopify refusing the token", async () => {
    await writeKeyCheck();
    await connection(encryptCredentials({ accessToken: "shpat_x" }, V), "SHOPIFY", "kc.myshopify.com");
    asServer(WRONG);
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await expect(runCatalogSync({ workspaceId: ws, brandId: brand })).rejects.toBeInstanceOf(CredentialsUnavailable);
    vi.unstubAllGlobals();
    expect(f).not.toHaveBeenCalled();
    const profile = await prisma.brandProfile.findFirstOrThrow({ where: { brandId: brand } });
    expect(profile.catalogSync).toMatchObject({ reason: "failed" });
  });
});
