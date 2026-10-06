import { Module } from "@nestjs/common";
import { ClientWebhookFanoutService } from "./client-webhook-fanout.service.js";

@Module({
  providers: [ClientWebhookFanoutService],
  exports: [ClientWebhookFanoutService],
})
export class ClientWebhookFanoutModule {}
