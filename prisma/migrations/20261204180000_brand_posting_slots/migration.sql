-- Preferred posting days and time (Settings -> Time zone), read by the Planner. Additive and nullable: no backfill.
ALTER TABLE "BrandProfile" ADD COLUMN "postingSlots" JSONB;
