import { describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { canonicalZone } from "@/server/brand-zone";

/**
 * Every zone putBrandZone can store (canonicalZone's output: the runtime's region names by today's name, and UTC) is one
 * Postgres knows, so `AT TIME ZONE` reads the same day the JS does. Checked against this Postgres's tzdata; another
 * server's (Neon) may differ by version: Europe/Kyiv needs tzdata 2022b, Pacific/Kanton 2021b.
 */
describe("canonicalZone and Postgres", () => {
  it("every name it can return is in pg_timezone_names", async () => {
    const names = [...new Set([...Intl.supportedValuesOf("timeZone"), "UTC"].map((z) => canonicalZone(z)))];
    expect(names).not.toContain(null);
    const known = new Set((await prisma.$queryRaw<{ name: string }[]>`SELECT name FROM pg_timezone_names`).map((r) => r.name.toLowerCase()));
    expect(names.filter((z) => !known.has(z!.toLowerCase()))).toEqual([]);
  });

  it("reads a canonical name with the offset's real sign", async () => {
    const [row] = await prisma.$queryRaw<{ local: string }[]>`
      SELECT to_char(('2026-01-01 00:00Z'::timestamptz AT TIME ZONE ${canonicalZone("Asia/Kolkata")}), 'YYYY-MM-DD HH24:MI') AS local`;
    expect(row!.local).toBe("2026-01-01 05:30");
  });
});
