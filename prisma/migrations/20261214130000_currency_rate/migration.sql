-- CreateTable
CREATE TABLE "CurrencyRate" (
    "id" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "perEur" DECIMAL(18,6) NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "setBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CurrencyRate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CurrencyRate_currency_effectiveFrom_key" ON "CurrencyRate"("currency", "effectiveFrom");

-- Seed (owner 2026-12-14): 1 EUR = 98 INR from 2000-01-01 (the earliest day the admin page accepts), so every ad day has a rate.
INSERT INTO "CurrencyRate" ("id", "currency", "perEur", "effectiveFrom") VALUES ('seed_inr_98', 'INR', 98, DATE '2000-01-01');
