-- Hand-written: Prisma can't express an index on lower(email), so a future `prisma migrate dev` diff will try to
-- drop it. Remove that DROP INDEX from the generated migration (same as Customer_brandId_name_key_idx and pg_trgm).
-- findUserByEmail (server/auth/user-by-email.ts) uses it when the lowercase lookup misses, so an unknown address
-- costs an index probe instead of a scan of User.
CREATE INDEX "User_email_lower_idx" ON "User" (lower("email"));
