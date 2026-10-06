-- CreateTable
CREATE TABLE "ClientWebhookDelivery" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "eventType" VARCHAR(80) NOT NULL,
    "sourceEventKey" VARCHAR(512) NOT NULL,
    "payload" JSONB NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processingLeaseUntil" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "responseStatus" INTEGER,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClientWebhookDelivery_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ClientWebhookDelivery_endpointId_eventType_sourceEventKey_key"
ON "ClientWebhookDelivery"("endpointId", "eventType", "sourceEventKey");

CREATE INDEX "ClientWebhookDelivery_deliveredAt_failedAt_nextAttemptAt_processingLeaseUntil_createdAt_idx"
ON "ClientWebhookDelivery"(
    "deliveredAt",
    "failedAt",
    "nextAttemptAt",
    "processingLeaseUntil",
    "createdAt"
);

CREATE INDEX "ClientWebhookDelivery_tenantId_createdAt_idx"
ON "ClientWebhookDelivery"("tenantId", "createdAt");

CREATE INDEX "ClientWebhookDelivery_endpointId_createdAt_idx"
ON "ClientWebhookDelivery"("endpointId", "createdAt");

ALTER TABLE "ClientWebhookDelivery"
ADD CONSTRAINT "ClientWebhookDelivery_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ClientWebhookDelivery"
ADD CONSTRAINT "ClientWebhookDelivery_endpointId_fkey"
FOREIGN KEY ("endpointId") REFERENCES "ClientWebhookEndpoint"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
