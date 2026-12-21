/**
 * Delete a brand's saved Search Console days and Google AI days, when a client asks: one site's, or every site's.
 * It refuses while a working Google login still reads the site, as the next daily sync would fill it again: disconnect
 * Google in Connections first. It can't be undone; Google keeps about 16 months, read again only if the site is chosen again.
 * What else came from them (SEO alerts, reports) stays.
 *   npm run delete:search-days -- <brandId> [siteUrl]
 */
import { prisma } from "@/server/db/prisma";
import { deleteSearchDays } from "@/server/data/analytics-days";

async function main() {
  const [brandId, siteUrl] = process.argv.slice(2);
  if (!brandId) {
    console.error("Usage: npm run delete:search-days -- <brandId> [siteUrl]");
    process.exit(1);
  }
  // Which database this will change (the .env it runs with), before it does.
  console.log(`Database: ${new URL(process.env.DATABASE_URL ?? "postgres://unknown").host}`);
  const gone = await deleteSearchDays(brandId, siteUrl);
  if (!gone) {
    console.error("A working Google login still reads this; nothing deleted. Disconnect Google in Connections first.");
    process.exitCode = 1;
    return;
  }
  console.log(`Deleted ${gone.aiDays} AI days, ${gone.searchRows} search rows and ${gone.queryRows} search term rows.`);
}

main().finally(() => prisma.$disconnect());
