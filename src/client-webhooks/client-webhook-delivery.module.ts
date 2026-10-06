import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module.js";
import { ClientWebhookDeliveryProcessorService } from "./client-webhook-delivery-processor.service.js";
import { ClientWebhookHttpService } from "./client-webhook-http.service.js";
import { ClientWebhookSecretService } from "./client-webhook-secret.service.js";

@Module({
  imports: [PrismaModule],
  providers: [
    ClientWebhookDeliveryProcessorService,
    ClientWebhookHttpService,
    ClientWebhookSecretService,
  ],
})
export class ClientWebhookDeliveryModule {}
