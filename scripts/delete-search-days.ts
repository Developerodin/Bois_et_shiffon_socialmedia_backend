/**
 * Delete a brand's saved Search Console days and Google AI days, when a client asks: one site's, or every site's.
 * Without --yes it only shows the business, its sites and how many rows each has. It refuses while a working Google login
 * still reads the site, as the next daily sync would fill it again (disconnect Google in Connections first), and while a
 * read of the site is running. It can't be undone; Google keeps about 16 months, read again only if the site is chosen again.
 * What else came from them (SEO alerts, reports) stays. An unknown business or site ends with an error.
 *   npm run delete:search-days -- <brandId> [siteUrl] [--yes]
 */
import { prisma } from "@/server/db/prisma";
import { deleteSearchDays, savedSearchSites } from "@/server/data/analytics-days";

const REFUSED = {
  login: "A working Google login still reads this; nothing deleted. Disconnect Google in Connections first.",
  running: "A read of this site is running now; nothing deleted. Run this again once it has finished.",
};

async function main() {
  const args = process.argv.slice(2);
  const yes = args.includes("--yes");
  const [brandId, siteUrl] = args.filter((a) => a !== "--yes");
  if (!brandId) {
    console.error("Usage: npm run delete:search-days -- <brandId> [siteUrl] [--yes]");
    process.exit(1);
  }
  // Which database this will change (the .env it runs with), before it does.
  console.log(`Database: ${new URL(process.env.DATABASE_URL ?? "postgres://unknown").host}`);
  const fail = (why: string) => {
    console.error(why);
    process.exitCode = 1;
  };
  const brand = await prisma.brand.findUnique({ where: { id: brandId }, select: { displayName: true } });
  if (!brand) return fail(`No business with the id ${brandId}; nothing deleted.`);
  console.log(`Business: ${brand.displayName}`);
  const all = await savedSearchSites(brandId);
  const sites = siteUrl === undefined ? all : all.filter((s) => s.siteUrl === siteUrl);
  if (!sites.length) return fail(`${siteUrl === undefined ? "It has no Search Console site" : `It has no site ${siteUrl}`}; nothing deleted. Its sites: ${all.map((s) => s.siteUrl).join(", ") || "none"}`);
  for (const s of sites) console.log(`  ${s.siteUrl}: ${s.aiDays} AI days, ${s.searchRows} search rows, ${s.queryRows} search term rows`);
  if (!yes) return console.log("Nothing deleted yet. Run it again with --yes to delete these.");
  const gone = await deleteSearchDays(brandId, siteUrl);
  if (typeof gone === "string") return fail(REFUSED[gone]);
  console.log(`Deleted ${gone.aiDays} AI days, ${gone.searchRows} search rows and ${gone.queryRows} search term rows.`);
}

main().finally(() => prisma.$disconnect());
