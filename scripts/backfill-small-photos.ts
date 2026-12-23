/**
 * Gives library photos uploaded before 2026-12-23 the small copy and blurred preview new uploads get. Writes to the
 * storage and database in .env, so --apply needs the owner's yes. Originals are only read.
 *
 *   npm run backfill:small-photos               dry run: counts only, reads no photo
 *   npm run backfill:small-photos -- --apply    writes
 *
 * Safe to stop and run again: a photo that has its copy is skipped. One that fails is named and left as it was.
 * Deploy the code that knows `smallKey` first; older code ignores it.
 * ponytail: one-off, one photo at a time; delete this script (and its npm script and test) once it has run on live.
 */
import { brandUploads } from "@/server/content/knowledge";
import { prisma } from "@/server/db/prisma";
import { smallKeyOf, storePreviews } from "@/server/storage/blur";
import { getMediaBytes, MEDIA_BUCKET } from "@/server/storage/media";
import { MEDIA_MAX_BYTES } from "@/shared";

export async function backfillSmallPhotos(opts: { apply: boolean }, log: (line: string) => void = console.log) {
  const counts = { photos: 0, missing: 0, copied: 0, previewOnly: 0, noPreview: 0, removed: 0, odd: 0, failed: 0 };
  const profiles = await prisma.brandProfile.findMany({ select: { workspaceId: true, brandId: true, uploads: true }, orderBy: { id: "asc" } });
  for (const { workspaceId, brandId, uploads } of profiles) {
    for (const { key, smallKey } of brandUploads(uploads)) {
      counts.photos++;
      // Only this brand's own .jpg or .png: smallKeyOf gives any other name back unchanged, and the copy would replace the photo.
      if (!key.startsWith(`${workspaceId}/${brandId}/`) || !/\.(jpg|png)$/.test(key)) {
        counts.odd++;
        continue;
      }
      if (smallKey === smallKeyOf(key)) continue;
      counts.missing++;
      if (!opts.apply) continue;
      try {
        const previews = await storePreviews(await getMediaBytes(key, MEDIA_MAX_BYTES), key);
        if (!previews.blur && !previews.smallKey) {
          counts.noPreview++;
          continue;
        }
        // One statement on the list as it is now: an upload or removal made meanwhile stays.
        const updated = await prisma.$executeRaw`
          UPDATE "BrandProfile" SET "uploads" = (
            SELECT jsonb_agg(CASE WHEN u ->> 'key' = ${key} THEN u || ${JSON.stringify(previews)}::jsonb ELSE u END ORDER BY n)
            FROM jsonb_array_elements("uploads") WITH ORDINALITY AS t(u, n))
          WHERE "brandId" = ${brandId} AND "workspaceId" = ${workspaceId} AND "uploads" @> ${JSON.stringify([{ key }])}::jsonb`;
        counts[!updated ? "removed" : previews.smallKey ? "copied" : "previewOnly"]++;
      } catch (e) {
        counts.failed++;
        log(`Failed ${key}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  log(`${opts.apply ? "Done" : "Dry run (pass --apply to write)"}: ${JSON.stringify(counts)}`);
  return counts;
}

// Run from the command line only (the test imports the function).
if (process.argv[1] && /backfill-small-photos\.ts$/.test(process.argv[1])) {
  console.log(`Database ${new URL(process.env.DATABASE_URL!).host}, bucket ${MEDIA_BUCKET}`);
  backfillSmallPhotos({ apply: process.argv.includes("--apply") })
    .then((c) => { if (c.failed) process.exitCode = 1; })
    .catch((e) => { console.error(e); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}
