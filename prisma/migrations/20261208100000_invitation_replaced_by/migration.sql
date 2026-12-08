-- Settings Phase 2: a resent (or re-sent) invitation points at the one that took its place. Nullable, no default, no
-- FK: old code ignores it and still reads the row as revoked (revokedAt is set too).
ALTER TABLE "Invitation" ADD COLUMN "replacedById" TEXT;
