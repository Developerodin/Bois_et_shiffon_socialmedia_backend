-- WORKFLOW notices: the workflow they are about and what they say (server/notifications/workflow.ts). Additive.
ALTER TABLE "Notification" ADD COLUMN "data" JSONB,
ADD COLUMN "workflowId" TEXT;

-- CreateIndex
CREATE INDEX "Notification_workflowId_idx" ON "Notification"("workflowId");

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "ContentWorkflow"("id") ON DELETE CASCADE ON UPDATE CASCADE;
