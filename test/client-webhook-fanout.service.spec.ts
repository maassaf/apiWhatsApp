import { jest } from "@jest/globals";
import {
  ClientWebhookEventType,
} from "../src/client-webhooks/client-webhook.types.js";
import { ClientWebhookFanoutService } from "../src/client-webhooks/client-webhook-fanout.service.js";

describe("ClientWebhookFanoutService", () => {
  const endpointFindMany = jest.fn();
  const deliveryCreateMany = jest.fn();
  const transaction = {
    clientWebhookEndpoint: { findMany: endpointFindMany },
    clientWebhookDelivery: { createMany: deliveryCreateMany },
  };
  const service = new ClientWebhookFanoutService();

  beforeEach(() => {
    jest.clearAllMocks();
    deliveryCreateMany.mockResolvedValue({ count: 0 });
  });

  it("does nothing when no active tenant endpoint selected the event", async () => {
    endpointFindMany.mockResolvedValue([]);

    await expect(
      service.enqueue(transaction as never, {
        tenantId: "tenant-1",
        eventType: ClientWebhookEventType.MESSAGE_RECEIVED,
        sourceEventKey: "wamid.1",
        data: { messageId: "message-1" },
      }),
    ).resolves.toBe(0);

    expect(endpointFindMany).toHaveBeenCalledWith({
      where: {
        tenantId: "tenant-1",
        active: true,
        events: { has: ClientWebhookEventType.MESSAGE_RECEIVED },
      },
      select: { id: true, secretVersion: true },
    });
    expect(deliveryCreateMany).not.toHaveBeenCalled();
  });

  it("creates one durable, deduplicable delivery per matching endpoint", async () => {
    endpointFindMany.mockResolvedValue([
      { id: "endpoint-1", secretVersion: 2 },
      { id: "endpoint-2", secretVersion: 7 },
    ]);
    deliveryCreateMany.mockResolvedValue({ count: 2 });
    const occurredAt = new Date("2026-10-06T00:15:00.000Z");

    await expect(
      service.enqueue(transaction as never, {
        tenantId: "tenant-1",
        eventType: ClientWebhookEventType.MESSAGE_DELIVERED,
        sourceEventKey: "wamid.1:DELIVERED:1760000000",
        occurredAt,
        data: {
          messageId: "message-1",
          status: "DELIVERED",
        },
      }),
    ).resolves.toBe(2);

    expect(deliveryCreateMany).toHaveBeenCalledWith({
      data: [
        {
          tenantId: "tenant-1",
          endpointId: "endpoint-1",
          eventType: ClientWebhookEventType.MESSAGE_DELIVERED,
          sourceEventKey: "wamid.1:DELIVERED:1760000000",
          signingSecretVersion: 2,
          payload: {
            version: 1,
            id: "wamid.1:DELIVERED:1760000000",
            type: ClientWebhookEventType.MESSAGE_DELIVERED,
            createdAt: occurredAt.toISOString(),
            data: {
              messageId: "message-1",
              status: "DELIVERED",
            },
          },
        },
        {
          tenantId: "tenant-1",
          endpointId: "endpoint-2",
          eventType: ClientWebhookEventType.MESSAGE_DELIVERED,
          sourceEventKey: "wamid.1:DELIVERED:1760000000",
          signingSecretVersion: 7,
          payload: {
            version: 1,
            id: "wamid.1:DELIVERED:1760000000",
            type: ClientWebhookEventType.MESSAGE_DELIVERED,
            createdAt: occurredAt.toISOString(),
            data: {
              messageId: "message-1",
              status: "DELIVERED",
            },
          },
        },
      ],
      skipDuplicates: true,
    });
  });
});
