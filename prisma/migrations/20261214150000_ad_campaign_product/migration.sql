-- AdCampaignProduct: the products each campaign advertised, rolling 7/30-day figures (campaign products, release 1). Additive only.

-- CreateEnum
CREATE TYPE "AdProductSource" AS ENUM ('SHOPPING', 'URL');

-- CreateTable
CREATE TABLE "AdCampaignProduct" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "platform" "AdPlatform" NOT NULL,
    "accountId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "source" "AdProductSource" NOT NULL,
    "itemKey" TEXT NOT NULL,
    "title" TEXT,
    "productId" TEXT,
    "currency" TEXT NOT NULL,
    "cost30" DECIMAL(14,2) NOT NULL,
    "clicks30" INTEGER NOT NULL,
    "impressions30" INTEGER NOT NULL,
    "conversions30" DECIMAL(12,2) NOT NULL,
    "conversionValue30" DECIMAL(14,2) NOT NULL,
    "cost7" DECIMAL(14,2) NOT NULL,
    "clicks7" INTEGER NOT NULL,
    "impressions7" INTEGER NOT NULL,
    "conversions7" DECIMAL(12,2) NOT NULL,
    "conversionValue7" DECIMAL(14,2) NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdCampaignProduct_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AdCampaignProduct_brandId_platform_accountId_campaignId_sou_key" ON "AdCampaignProduct"("brandId", "platform", "accountId", "campaignId", "source", "itemKey");

-- AddForeignKey
ALTER TABLE "AdCampaignProduct" ADD CONSTRAINT "AdCampaignProduct_brandId_workspaceId_fkey" FOREIGN KEY ("brandId", "workspaceId") REFERENCES "Brand"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
