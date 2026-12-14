import { describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { getTransients, putTransients } from "@/server/db/transient";

/** Many short cache rows at once (the Google geo-name cache) against Postgres. */
describe("getTransients and putTransients", () => {
  it("writes 500 rows in one statement, overwrites existing ones, and reads back only live rows", async () => {
    await prisma.transientEntry.create({ data: { key: "g:old", value: { n: "stale" }, expiresAt: new Date(Date.now() - 1) } });
    await prisma.transientEntry.create({ data: { key: "g:0", value: { n: "before" }, expiresAt: new Date(Date.now() + 60_000) } });
    await putTransients(Array.from({ length: 500 }, (_, i) => ({ key: `g:${i}`, value: { n: `name ${i}`, quote: "it's \"fine\"" } })), 60_000);
    expect(await prisma.transientEntry.count({ where: { key: { startsWith: "g:" } } })).toBe(501);
    const got = await getTransients<{ n: string; quote: string }>(["g:0", "g:499", "g:old", "g:missing"]);
    expect(Object.fromEntries(got)).toEqual({ "g:0": { n: "name 0", quote: "it's \"fine\"" }, "g:499": { n: "name 499", quote: "it's \"fine\"" } });
    const row = await prisma.transientEntry.findUniqueOrThrow({ where: { key: "g:0" } });
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
  });
});
