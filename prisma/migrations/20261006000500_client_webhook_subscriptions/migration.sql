-- CreateTable
CREATE TABLE "ClientWebhookEndpoint" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "url" VARCHAR(2048) NOT NULL,
    "secretCiphertext" TEXT NOT NULL,
    "secretIv" TEXT NOT NULL,
    "secretTag" TEXT NOT NULL,
    "events" TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClientWebhookEndpoint_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ClientWebhookEndpoint_tenantId_name_key"
ON "ClientWebhookEndpoint"("tenantId", "name");

CREATE INDEX "ClientWebhookEndpoint_tenantId_active_updatedAt_idx"
ON "ClientWebhookEndpoint"("tenantId", "active", "updatedAt");

ALTER TABLE "ClientWebhookEndpoint"
ADD CONSTRAINT "ClientWebhookEndpoint_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
