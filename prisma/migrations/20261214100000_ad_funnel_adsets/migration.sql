-- The Meta funnel per campaign day and ad sets per day (ads report redesign R3). Additive only: old code ignores both.

-- AlterTable
ALTER TABLE "AdDay" ADD COLUMN     "addsToCart" INTEGER,
ADD COLUMN     "paymentInfo" INTEGER;

-- CreateTable
CREATE TABLE "AdSetDay" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "adSetId" TEXT NOT NULL,
    "adSetName" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "currency" TEXT NOT NULL,
    "spend" DECIMAL(14,2) NOT NULL,
    "impressions" INTEGER NOT NULL,
    "clicks" INTEGER NOT NULL,
    "purchases" DECIMAL(12,2) NOT NULL,
    "purchaseValue" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "AdSetDay_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AdSetDay_brandId_accountId_day_adSetId_key" ON "AdSetDay"("brandId", "accountId", "day", "adSetId");

-- AddForeignKey
ALTER TABLE "AdSetDay" ADD CONSTRAINT "AdSetDay_brandId_workspaceId_fkey" FOREIGN KEY ("brandId", "workspaceId") REFERENCES "Brand"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
