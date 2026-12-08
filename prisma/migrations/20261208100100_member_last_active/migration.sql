-- Don't rename or squash this folder: lastActiveSince() (server/services/workspace-admin.ts) reads its name from
-- _prisma_migrations.
-- Settings Phase 2: when this person last used this workspace, written at most hourly. Nullable, no default: old
-- code never reads or writes it.
ALTER TABLE "WorkspaceMember" ADD COLUMN "lastActiveAt" TIMESTAMP(3);
