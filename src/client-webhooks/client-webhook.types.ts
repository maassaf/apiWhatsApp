export enum ClientWebhookEventType {
  MESSAGE_RECEIVED = "message.received",
  MESSAGE_SUBMITTED = "message.submitted",
  MESSAGE_SENT = "message.sent",
  MESSAGE_DELIVERED = "message.delivered",
  MESSAGE_READ = "message.read",
  MESSAGE_FAILED = "message.failed",
  CONVERSATION_OPENED = "conversation.opened",
  CONVERSATION_RESOLVED = "conversation.resolved",
  CAMPAIGN_STARTED = "campaign.started",
  CAMPAIGN_COMPLETED = "campaign.completed",
  CAMPAIGN_CANCELLED = "campaign.cancelled",
  CAMPAIGN_FAILED = "campaign.failed",
}

export const CLIENT_WEBHOOK_EVENT_TYPES: ClientWebhookEventType[] =
  Object.values(ClientWebhookEventType);

export interface ClientWebhookEnvelope {
  version: 1;
  id: string;
  type: ClientWebhookEventType;
  createdAt: string;
  data: Record<string, unknown>;
}
