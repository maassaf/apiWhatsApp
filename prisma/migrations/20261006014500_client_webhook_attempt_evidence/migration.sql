CREATE TYPE "ClientWebhookDeliveryAttemptOutcome" AS ENUM (
  'SUCCESS',
  'RETRY_SCHEDULED',
  'FAILED_TERMINAL',
  'SUPERSEDED'
);

ALTER TABLE "ClientWebhookDelivery"
ADD COLUMN "redriveCount" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "ClientWebhookDeliveryAttempt" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "endpointId" UUID NOT NULL,
  "deliveryId" UUID NOT NULL,
  "redriveSequence" INTEGER NOT NULL,
  "attemptNumber" INTEGER NOT NULL,
  "outcome" "ClientWebhookDeliveryAttemptOutcome" NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL,
  "completedAt" TIMESTAMP(3) NOT NULL,
  "durationMs" INTEGER NOT NULL,
  "responseStatus" INTEGER,
  "errorSummary" VARCHAR(1000),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ClientWebhookDeliveryAttempt_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ClientWebhookDeliveryAttempt_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ClientWebhookDeliveryAttempt_endpointId_fkey"
    FOREIGN KEY ("endpointId") REFERENCES "ClientWebhookEndpoint"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ClientWebhookDeliveryAttempt_deliveryId_fkey"
    FOREIGN KEY ("deliveryId") REFERENCES "ClientWebhookDelivery"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ClientWebhookAttempt_delivery_cycle_attempt_key"
ON "ClientWebhookDeliveryAttempt"("deliveryId", "redriveSequence", "attemptNumber");

CREATE INDEX "ClientWebhookAttempt_tenant_created_idx"
ON "ClientWebhookDeliveryAttempt"("tenantId", "createdAt");

CREATE INDEX "ClientWebhookAttempt_tenant_outcome_completed_idx"
ON "ClientWebhookDeliveryAttempt"("tenantId", "outcome", "completedAt");

CREATE INDEX "ClientWebhookAttempt_endpoint_created_idx"
ON "ClientWebhookDeliveryAttempt"("endpointId", "createdAt");

CREATE INDEX "ClientWebhookAttempt_endpoint_outcome_completed_idx"
ON "ClientWebhookDeliveryAttempt"("endpointId", "outcome", "completedAt");

CREATE INDEX "ClientWebhookAttempt_delivery_created_idx"
ON "ClientWebhookDeliveryAttempt"("deliveryId", "createdAt");
