-- Automatic review replies (Google Business plan §5, R4a): per-brand settings and consent, and one row per review we
-- work on. Additive only; nothing writes either table while GOOGLE_REVIEW_REPLIES_ENABLED is off.
-- The foreign keys briefly lock "Brand" and "User": give up after 5 s rather than hold up the site. The file is one
-- transaction, so a timeout leaves nothing behind: `prisma migrate resolve --rolled-back 20261222110100_review_replies`,
-- then deploy again.
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "ReviewReplySettings" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'OFF',
    "autoStars" INTEGER[] DEFAULT ARRAY[4, 5]::INTEGER[],
    "ratingOnly" BOOLEAN NOT NULL DEFAULT true,
    "signature" TEXT,
    "holdMinutes" INTEGER NOT NULL DEFAULT 60,
    "dailyCap" INTEGER NOT NULL DEFAULT 10,
    "since" TIMESTAMP(3),
    "consentBy" TEXT,
    "consentAt" TIMESTAMP(3),
    "consentVersion" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReviewReplySettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReviewReply" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "reviewCreateTime" TIMESTAMP(3) NOT NULL,
    "reviewUpdateTime" TIMESTAMP(3),
    "rating" INTEGER,
    "language" TEXT,
    "draft" TEXT,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "mode" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "aiAttempts" INTEGER NOT NULL DEFAULT 0,
    "busyTries" INTEGER NOT NULL DEFAULT 0,
    "checks" INTEGER NOT NULL DEFAULT 0,
    "resends" INTEGER NOT NULL DEFAULT 0,
    "dueAt" TIMESTAMP(3),
    "claimedAt" TIMESTAMP(3),
    "googleState" TEXT,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "postedAt" TIMESTAMP(3),
    "aiRunId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReviewReply_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReviewReplySettings_brandId_key" ON "ReviewReplySettings"("brandId");

-- CreateIndex
CREATE INDEX "ReviewReplySettings_consentBy_idx" ON "ReviewReplySettings"("consentBy");

-- CreateIndex
CREATE INDEX "ReviewReply_brandId_status_idx" ON "ReviewReply"("brandId", "status");

-- CreateIndex
CREATE INDEX "ReviewReply_reviewCreateTime_idx" ON "ReviewReply"("reviewCreateTime");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewReply_brandId_locationId_reviewId_key" ON "ReviewReply"("brandId", "locationId", "reviewId");

-- AddForeignKey
ALTER TABLE "ReviewReplySettings" ADD CONSTRAINT "ReviewReplySettings_brandId_workspaceId_fkey" FOREIGN KEY ("brandId", "workspaceId") REFERENCES "Brand"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewReplySettings" ADD CONSTRAINT "ReviewReplySettings_consentBy_fkey" FOREIGN KEY ("consentBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewReply" ADD CONSTRAINT "ReviewReply_brandId_workspaceId_fkey" FOREIGN KEY ("brandId", "workspaceId") REFERENCES "Brand"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;


-- Checks the code relies on (Prisma doesn't model them).
ALTER TABLE "ReviewReplySettings" ADD CONSTRAINT "review_reply_settings_mode" CHECK ("mode" IN ('OFF', 'APPROVAL', 'AUTO'));
ALTER TABLE "ReviewReplySettings" ADD CONSTRAINT "review_reply_settings_auto_consent" CHECK ("mode" <> 'AUTO' OR "consentAt" IS NOT NULL);
ALTER TABLE "ReviewReplySettings" ADD CONSTRAINT "review_reply_settings_stars" CHECK ("autoStars" <@ ARRAY[4, 5]::INTEGER[]);
ALTER TABLE "ReviewReplySettings" ADD CONSTRAINT "review_reply_settings_signature" CHECK (char_length("signature") <= 80);
ALTER TABLE "ReviewReplySettings" ADD CONSTRAINT "review_reply_settings_hold" CHECK ("holdMinutes" BETWEEN 0 AND 1440);
ALTER TABLE "ReviewReplySettings" ADD CONSTRAINT "review_reply_settings_cap" CHECK ("dailyCap" BETWEEN 1 AND 50);
ALTER TABLE "ReviewReply" ADD CONSTRAINT "review_reply_status" CHECK ("status" IN ('DRAFTING', 'DRAFTED', 'APPROVED', 'POSTING', 'POSTED', 'SKIPPED', 'FAILED', 'UNKNOWN'));
ALTER TABLE "ReviewReply" ADD CONSTRAINT "review_reply_mode" CHECK ("mode" IN ('APPROVAL', 'AUTO', 'MANUAL'));
