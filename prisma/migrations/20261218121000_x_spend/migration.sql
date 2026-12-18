-- New columns (empty, or off) and a new table: nothing existing is rewritten, and a server from before them doesn't read them.
ALTER TABLE "Workspace" ADD COLUMN "xAllowed" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "IntegrationConnection" ADD COLUMN "xTier" TEXT;

ALTER TABLE "ContentItem" ADD COLUMN "madeWithAi" BOOLEAN;

CREATE TABLE "XSpend" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "attemptId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "XSpend_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "XSpend_attemptId_key" ON "XSpend"("attemptId");

CREATE INDEX "XSpend_workspaceId_month_idx" ON "XSpend"("workspaceId", "month");
