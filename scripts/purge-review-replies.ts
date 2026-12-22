/**
 * Rollback purge for review replies (Google Business plan §14, before rolling the code back past R4a/R4b): older code
 * prunes none of these rows. Needs the owner's yes before it runs against Neon.
 *   npm run purge:review-replies            counts only
 *   npm run purge:review-replies -- --yes   deletes, in one transaction
 * Removes ReviewReply and ReviewReplySettings rows, REVIEW_REPLY notices and pending or parked reviews.draft /
 * reviews.reply / reviews.reply.check jobs, and strips `google.review.replied` audits to who and when (the review id,
 * the reply text, the mode and the reply row). Enum values stay (unused).
 */
import { prisma } from "@/server/db/prisma";

const JOBS = ["reviews.draft", "reviews.reply", "reviews.reply.check"];
const yes = process.argv.includes("--yes");

const jobs = { type: { in: JOBS }, status: { not: "COMPLETED" as const } };
const counts = {
  reviewReply: await prisma.reviewReply.count(),
  reviewReplySettings: await prisma.reviewReplySettings.count(),
  notices: await prisma.notification.count({ where: { kind: "REVIEW_REPLY" } }),
  jobs: await prisma.job.count({ where: jobs }),
  audits: (await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM "AuditEvent" WHERE action = 'google.review.replied'
      AND (metadata ? 'reviewId' OR metadata ? 'comment' OR metadata ? 'mode' OR metadata ? 'replyId')`)[0]!.n,
};
console.log(JSON.stringify({ [yes ? "deleting" : "would delete"]: counts }, null, 2));

if (yes) {
  await prisma.$transaction([
    prisma.reviewReply.deleteMany({}),
    prisma.reviewReplySettings.deleteMany({}),
    prisma.notification.deleteMany({ where: { kind: "REVIEW_REPLY" } }),
    prisma.job.deleteMany({ where: jobs }),
    prisma.$executeRaw`
      UPDATE "AuditEvent" SET metadata = metadata - 'reviewId' - 'comment' - 'mode' - 'replyId'
      WHERE action = 'google.review.replied' AND (metadata ? 'reviewId' OR metadata ? 'comment' OR metadata ? 'mode' OR metadata ? 'replyId')`,
  ]);
  console.log("done");
}
await prisma.$disconnect();
