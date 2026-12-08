-- Settings Phase 2: when this person last used this workspace, written at most hourly. Nullable, no default: old
-- code never reads or writes it.
ALTER TABLE "WorkspaceMember" ADD COLUMN "lastActiveAt" TIMESTAMP(3);
