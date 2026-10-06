-- AlterTable
ALTER TABLE "ApiKey"
ADD COLUMN "allowedCidrs" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
