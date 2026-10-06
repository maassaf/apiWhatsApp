import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module.js";
import { ClientWebhookSecretService } from "./client-webhook-secret.service.js";
import { ClientWebhooksController } from "./client-webhooks.controller.js";
import { ClientWebhooksService } from "./client-webhooks.service.js";

@Module({
  imports: [PrismaModule],
  controllers: [ClientWebhooksController],
  providers: [ClientWebhooksService, ClientWebhookSecretService],
  exports: [ClientWebhookSecretService],
})
export class ClientWebhooksModule {}
