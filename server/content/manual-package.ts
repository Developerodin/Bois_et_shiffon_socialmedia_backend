import { prisma } from "@/server/db/prisma";
import { approvedMedia, currentApproval, loadItem, ownMediaKey, productGate, PublishingError, TX } from "@/server/services/publishing";
import { signedMediaUrl } from "@/server/storage/media";
import { postText } from "@/shared";

type BrandScope = { workspaceId: string; brandId: string };
/** The channels posted by hand from their approved text and pictures (LinkedIn and X while no account is connected; with one a person may still post by hand). */
const MANUAL = ["LINKEDIN_POST", "X_POST"];

/**
 * What a person needs to post an approved LinkedIn or X post themselves (post editor plan PR-10): the approved text
 * exactly as it would be posted (postText) and the approved pictures in order (approvedMedia, this brand's own only),
 * as links good for an hour. Refused unless the approval holds and no product or offer issue stops it, the same gates
 * as a story's package (storyPackage).
 */
export async function manualPackage(scope: BrandScope, itemId: string) {
  const { item, latest } = await prisma.$transaction(async (tx) => {
    const { item, latest } = await loadItem(scope, itemId, tx);
    if (!MANUAL.includes(item.channel)) throw new PublishingError("Post not found", 404);
    const approval = await currentApproval(item.id, latest, item.channel, tx);
    if (item.status !== "APPROVED" || !approval || !latest) throw new PublishingError("Approve the post first.", 409, "package.notApproved");
    const refused = (await productGate(tx, scope, { latest, approval, at: new Date() })).find((i) => i.refuses);
    if (refused) throw new PublishingError(refused.message, 409, "package.gate");
    return { item, latest };
  }, TX);
  const keys = approvedMedia(item.channel, latest.body).filter((k) => ownMediaKey(scope, k));
  const pictures = await Promise.all(keys.map(async (key, i) => ({ n: i + 1, url: await signedMediaUrl(key, 3600), ext: /\.png$/i.test(key) ? "png" : "jpg" })));
  return { channel: item.channel, version: latest.version, text: postText(latest.body as Parameters<typeof postText>[0]), pictures };
}
