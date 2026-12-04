-- Data only: each post's own productIds (the calendar's product filter) becomes its latest version's list (what the
-- product gate, the card and the edit read), as saveDraft and the Creator's switch now keep them. Before this, an edit
-- or a switch left the item's list on the brief's original products.
-- * Only posts whose latest version body has a productIds array; bodies without one (stories, Studio reels, versions
--   written before products were stored on them) are left alone, and so are empty lists: a Creator switch that found
--   nothing in stock writes [] to the version but keeps the item's planned products (Quality reads them as product-focused).
-- * The latest version is read through the (contentItemId, version) unique index (LATERAL ... LIMIT 1), not a sort of
--   the whole ContentVersion table.
-- * Re-run safe: only rows whose list differs are written. It takes no per-post lock, so a version saved while it runs
--   could be overwritten with the older list; run it again once the new server is up:
--   npx prisma db execute --file prisma/migrations/20261204100000_content_item_product_ids_backfill/migration.sql
WITH latest AS (
  SELECT i."id", ARRAY(SELECT jsonb_array_elements_text(v.body->'productIds')) AS ids
  FROM "ContentItem" i
  CROSS JOIN LATERAL (
    SELECT cv.body FROM "ContentVersion" cv WHERE cv."contentItemId" = i."id" ORDER BY cv.version DESC LIMIT 1
  ) v
  WHERE jsonb_typeof(v.body->'productIds') = 'array' AND jsonb_array_length(v.body->'productIds') > 0
)
UPDATE "ContentItem" i
SET "productIds" = latest.ids
FROM latest
WHERE latest."id" = i."id" AND i."productIds" IS DISTINCT FROM latest.ids;
