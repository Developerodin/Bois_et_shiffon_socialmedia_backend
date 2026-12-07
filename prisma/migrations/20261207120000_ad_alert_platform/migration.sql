-- Which platform an ads alert belongs to. Every existing alert is Meta's, so the default fills them; the old client
-- never selects the column, so it can run against this database.
ALTER TABLE "AdAlert" ADD COLUMN "platform" "AdPlatform" NOT NULL DEFAULT 'META';
