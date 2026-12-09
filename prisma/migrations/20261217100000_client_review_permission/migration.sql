-- content.approveAsClient (makes a project grant a client grant, isClientGrant) goes to the built-in Client reviewer
-- row of every workspace, as SYSTEM_ROLES (permissions.catalog.ts) now seeds new ones. Data only; the same shape as
-- 20261204170000_content_approve_date_change_approver. Matched by isSystem + slug: a custom role with the slug and every
-- other role are left alone. Re-run safe: only a missing key is appended.
UPDATE "Role"
SET "permissions" = "permissions" || ARRAY(
      SELECT k FROM unnest(ARRAY['content.approveAsClient']::TEXT[]) WITH ORDINALITY AS a(k, n)
      WHERE k <> ALL("permissions") ORDER BY n
    ),
    "updatedAt" = now()
WHERE "isSystem" AND "slug" IN ('client-reviewer')
  AND NOT ("permissions" @> ARRAY['content.approveAsClient']::TEXT[]);
