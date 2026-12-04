-- content.approveDateChange (Override on "the date changed while you were reviewing") also goes to the built-in
-- Approver row of every workspace, as SYSTEM_ROLES (permissions.catalog.ts) now seeds new ones: the people who approve
-- posts can confirm a moved date themselves. The same shape as 20261204160200_content_approve_date_change. Owners can
-- take it away again in the permission matrix. Matched by isSystem + slug: a custom role with the slug, the Client
-- reviewer and every other role are left alone. Re-run safe: only a missing key is appended.
UPDATE "Role"
SET "permissions" = "permissions" || ARRAY(
      SELECT k FROM unnest(ARRAY['content.approveDateChange']::TEXT[]) WITH ORDINALITY AS a(k, n)
      WHERE k <> ALL("permissions") ORDER BY n
    ),
    "updatedAt" = now()
WHERE "isSystem" AND "slug" IN ('approver')
  AND NOT ("permissions" @> ARRAY['content.approveDateChange']::TEXT[]);
