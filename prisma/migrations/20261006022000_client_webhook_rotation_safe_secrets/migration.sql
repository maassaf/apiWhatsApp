ALTER TABLE "ClientWebhookEndpoint"
ADD COLUMN "secretVersion" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "ClientWebhookDelivery"
ADD COLUMN "signingSecretVersion" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "ClientWebhookSigningSecret" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "secretCiphertext" TEXT NOT NULL,
    "secretIv" TEXT NOT NULL,
    "secretTag" TEXT NOT NULL,
    "retiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClientWebhookSigningSecret_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ClientWebhookSigningSecret_endpoint_version_key"
ON "ClientWebhookSigningSecret"("endpointId", "version");

CREATE INDEX "ClientWebhookSigningSecret_tenant_retired_idx"
ON "ClientWebhookSigningSecret"("tenantId", "retiredAt");

CREATE INDEX "ClientWebhookSigningSecret_endpoint_retired_idx"
ON "ClientWebhookSigningSecret"("endpointId", "retiredAt");

ALTER TABLE "ClientWebhookSigningSecret"
ADD CONSTRAINT "ClientWebhookSigningSecret_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ClientWebhookSigningSecret"
ADD CONSTRAINT "ClientWebhookSigningSecret_endpointId_fkey"
FOREIGN KEY ("endpointId") REFERENCES "ClientWebhookEndpoint"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
