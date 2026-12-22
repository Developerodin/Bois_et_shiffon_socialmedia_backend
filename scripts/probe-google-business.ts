/**
 * Probe the real Business Profile APIs once (server/data/google-business-probe.ts): only with the owner's OK, after
 * Google approved Basic API Access. Read-only: one read-only transaction for the brand's connection, the token renewed
 * in memory, about 12 calls. Prints statuses, counts, dates and latencies only.
 *
 *   npm run probe:google-business -- <brandId>
 *
 * The database URL is DATABASE_URL_UNPOOLED, passed to the client explicitly (the pooler doesn't keep a transaction's
 * settings). The answers go into the probe-values commit (EARLIEST_DAYS, LATE_DAYS, the zone note).
 */
import { PrismaClient } from "@prisma/client";
import { memoryAccess, readProbeConnection, runProbe } from "@/server/data/google-business-probe";
import { zoneToday } from "@/server/data/sources";

const brandId = process.argv[2];
const url = process.env.DATABASE_URL_UNPOOLED;
if (!brandId || !url) {
  console.error("usage: npm run probe:google-business -- <brandId>  (DATABASE_URL_UNPOOLED set)");
  process.exit(1);
}
const db = new PrismaClient({ datasourceUrl: url });
try {
  const conn = await readProbeConnection(db, brandId);
  await db.$disconnect();
  if (!conn) {
    console.error("no ACTIVE Business Profile connection for that brand");
    process.exit(1);
  }
  await runProbe(memoryAccess(conn), conn.externalAccountId, zoneToday("UTC"));
} finally {
  await db.$disconnect();
}
