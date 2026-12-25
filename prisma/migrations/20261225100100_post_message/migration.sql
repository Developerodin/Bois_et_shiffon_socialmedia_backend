-- Messages on a post ("Tell the team"). Additive only.
-- The foreign key briefly locks "ContentItem": give up after 5 s rather than hold up the site. The file is one
-- transaction, so a timeout leaves nothing behind: `prisma migrate resolve --rolled-back 20261225100100_post_message`,
-- then deploy again.
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "PostMessage" (
    "id" TEXT NOT NULL,
    "contentItemId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "toId" TEXT,
    "clientId" TEXT,
    "replyToId" TEXT,
    "body" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PostMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PostMessage_contentItemId_authorId_requestId_key" ON "PostMessage"("contentItemId", "authorId", "requestId");

-- AddForeignKey
ALTER TABLE "PostMessage" ADD CONSTRAINT "PostMessage_contentItemId_fkey" FOREIGN KEY ("contentItemId") REFERENCES "ContentItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
