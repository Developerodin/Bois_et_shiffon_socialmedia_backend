-- AdCampaign: each ad account's campaigns with status and budget (ads roadmap A). Additive only.

-- CreateEnum
CREATE TYPE "AdCampaignStatus" AS ENUM ('ACTIVE', 'PAUSED', 'REMOVED');

-- CreateEnum
CREATE TYPE "AdBudgetPeriod" AS ENUM ('DAILY', 'LIFETIME');

-- CreateTable
CREATE TABLE "AdCampaign" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "platform" "AdPlatform" NOT NULL,
    "accountId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "AdCampaignStatus" NOT NULL,
    "platformStatus" TEXT NOT NULL,
    "deliveryStatus" TEXT,
    "objective" TEXT,
    "budget" DECIMAL(14,2),
    "budgetPeriod" "AdBudgetPeriod",
    "budgetShared" BOOLEAN NOT NULL DEFAULT false,
    "startAt" TIMESTAMP(3),
    "endAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AdCampaign_brandId_platform_status_idx" ON "AdCampaign"("brandId", "platform", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AdCampaign_brandId_platform_accountId_campaignId_key" ON "AdCampaign"("brandId", "platform", "accountId", "campaignId");

-- AddForeignKey
ALTER TABLE "AdCampaign" ADD CONSTRAINT "AdCampaign_brandId_workspaceId_fkey" FOREIGN KEY ("brandId", "workspaceId") REFERENCES "Brand"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
