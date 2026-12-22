/**
 * The morning check after GOOGLE_BUSINESS_SYNC_ENABLED goes on (server/data/google-business-check.ts). Read-only;
 * prints counts and source ids. Exit 1 when anything is kept past Google's 30-day line.
 *   npm run check:google-business
 * Also look at the logs for "[google-business]" 429s ("rate_limited") and "page cap".
 */
import { prisma } from "@/server/db/prisma";
import { businessMorningCheck } from "@/server/data/google-business-check";

const r = await businessMorningCheck();
console.log(JSON.stringify(r, null, 2));
await prisma.$disconnect();
if (Object.values(r.keptTooLong).some((n) => n > 0)) process.exit(1);
