import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";

// Short-lived values shared across instances (challenges, in-flight markers, read caches).
// Expired rows are ignored on read and deleted by the worker's pruneOldRows.
// Exceptions, permanent rows (100-year expiry) that must never be cleared: credentials:key-check:* (server/crypto/
// key-check.ts) and site-analytics:property:* (server/services/site-analytics.ts).

const json = (value: unknown) => JSON.stringify(value ?? null);

export async function getTransient<T>(key: string): Promise<T | null> {
  const row = await prisma.transientEntry.findUnique({ where: { key } });
  return row && row.expiresAt > new Date() ? (row.value as T) : null;
}

export async function putTransient(key: string, value: unknown, ttlMs: number): Promise<void> {
  const expiresAt = new Date(Date.now() + ttlMs);
  const v = (value ?? null) as Prisma.InputJsonValue;
  await prisma.transientEntry.upsert({ where: { key }, create: { key, value: v, expiresAt }, update: { value: v, expiresAt } });
}

/** The live entries of `keys`, in one query; expired and missing keys are left out. */
export async function getTransients<T>(keys: string[]): Promise<Map<string, T>> {
  if (!keys.length) return new Map();
  const rows = await prisma.transientEntry.findMany({ where: { key: { in: keys } } });
  const now = new Date();
  return new Map(rows.filter((r) => r.expiresAt > now).map((r) => [r.key, r.value as T]));
}

/** Writes every entry with one expiry in one statement (one round trip however many). */
export async function putTransients(entries: { key: string; value: unknown }[], ttlMs: number): Promise<void> {
  if (!entries.length) return;
  const expiresAt = new Date(Date.now() + ttlMs);
  await prisma.$executeRaw`
    INSERT INTO "TransientEntry" ("key", "value", "expiresAt")
    SELECT k, v::jsonb, ${expiresAt} FROM unnest(${entries.map((e) => e.key)}::text[], ${entries.map((e) => json(e.value))}::text[]) AS t(k, v)
    ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "expiresAt" = EXCLUDED."expiresAt"`;
}

/** True only if no live entry held the key; an expired one is taken over. */
export async function claimTransient(key: string, value: unknown, ttlMs: number): Promise<boolean> {
  const expiresAt = new Date(Date.now() + ttlMs);
  const rows = await prisma.$queryRaw<{ key: string }[]>`
    INSERT INTO "TransientEntry" ("key", "value", "expiresAt")
    VALUES (${key}, ${json(value)}::jsonb, ${expiresAt})
    ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "expiresAt" = EXCLUDED."expiresAt"
    WHERE "TransientEntry"."expiresAt" < now()
    RETURNING "key"`;
  return rows.length > 0;
}

/** Reads and deletes a live entry in one statement, so only one caller gets it. */
export async function takeTransient<T>(key: string): Promise<T | null> {
  const rows = await prisma.$queryRaw<{ value: T }[]>`
    DELETE FROM "TransientEntry" WHERE "key" = ${key} AND "expiresAt" > now() RETURNING "value"`;
  return rows[0]?.value ?? null;
}

/** Deletes the entry; with `owner`, only while it still holds that value (a claim taken over after expiry is left alone). */
export async function dropTransient(key: string, owner?: unknown): Promise<void> {
  if (owner === undefined) {
    await prisma.transientEntry.deleteMany({ where: { key } });
    return;
  }
  await prisma.$executeRaw`DELETE FROM "TransientEntry" WHERE "key" = ${key} AND "value" = ${json(owner)}::jsonb`;
}
