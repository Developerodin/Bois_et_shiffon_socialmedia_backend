-- YouTube publishing: the channel connection and its content channel. Values only; nothing uses them in this migration.
ALTER TYPE "IntegrationProvider" ADD VALUE 'YOUTUBE';
ALTER TYPE "ContentChannel" ADD VALUE 'YOUTUBE_VIDEO';
