import { jest } from "@jest/globals";
import { MessageStatus } from "../src/generated/prisma/client.js";
import { PrismaService } from "../src/prisma/prisma.service.js";
import { WebhookStatusService } from "../src/webhooks/webhook-status.service.js";

describe("WebhookStatusService", () => {
  const queryRaw = jest.fn();
  const messageUpdate = jest.fn();
  const statusEventCreate = jest.fn();
  const webhookUpdate = jest.fn();
  const fanoutEnqueue = jest.fn();

  const transaction = jest.fn(async (callback: (client: unknown) => Promise<unknown>) =>
    callback({
      $queryRaw: queryRaw,
      messageStatusEvent: { create: statusEventCreate },
      message: { update: messageUpdate },
    }),
  );

  const prisma = {
    webhookEvent: { update: webhookUpdate },
    $transaction: transaction,
  } as unknown as PrismaService;

  const service = new WebhookStatusService(
    prisma,
    { enqueue: fanoutEnqueue } as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    queryRaw.mockResolvedValue([]);
    statusEventCreate.mockResolvedValue({});
    messageUpdate.mockResolvedValue({});
    webhookUpdate.mockResolvedValue({});
    fanoutEnqueue.mockResolvedValue(1);
  });

  it("advances a delivered message to read using the provider timestamp", async () => {
    queryRaw.mockResolvedValue([
      {
        id: "7f6fd8fe-476a-4c7a-af8c-498528ecbf5a",
        status: MessageStatus.DELIVERED,
        tenantId: "123e4567-e89b-12d3-a456-426614174000",
      },
    ]);

    await service.processWebhookEvent(
      "7ab3f1da-fd64-42e4-89b6-f028c2591306",
      deliveryPayload("wamid.test-1", "read", "1700000000"),
    );

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(renderSql(queryRaw.mock.calls[0]?.[0])).toContain("FOR UPDATE");
    expect(statusEventCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: MessageStatus.READ,
        createdAt: new Date(1700000000 * 1000),
      }),
    });

    expect(messageUpdate).toHaveBeenCalledWith({
      where: { id: "7f6fd8fe-476a-4c7a-af8c-498528ecbf5a" },
      data: expect.objectContaining({
        status: MessageStatus.READ,
        readAt: new Date(1700000000 * 1000),
      }),
    });

    expect(webhookUpdate).toHaveBeenCalledWith({
      where: { id: "7ab3f1da-fd64-42e4-89b6-f028c2591306" },
      data: expect.objectContaining({ processed: true }),
    });
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.any(Object) }),
      {
        tenantId: "123e4567-e89b-12d3-a456-426614174000",
        eventType: "message.read",
        sourceEventKey: "wamid.test-1:READ:1700000000",
        occurredAt: new Date(1700000000 * 1000),
        data: {
          messageId: "7f6fd8fe-476a-4c7a-af8c-498528ecbf5a",
          providerMessageId: "wamid.test-1",
          status: MessageStatus.READ,
        },
      },
    );
  });

  it("records but does not apply a delayed sent event after the locked message is already read", async () => {
    queryRaw.mockResolvedValue([
      {
        id: "ac196dfc-e62c-4e5b-aeb2-29f1ff6d9095",
        status: MessageStatus.READ,
        tenantId: "123e4567-e89b-12d3-a456-426614174000",
      },
    ]);

    await service.processWebhookEvent(
      "4351c373-6491-481a-af8b-ebfb85d7463b",
      deliveryPayload("wamid.test-2", "sent", "1700000001"),
    );

    expect(statusEventCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: MessageStatus.SENT }),
    });
    expect(messageUpdate).not.toHaveBeenCalled();
    expect(fanoutEnqueue).not.toHaveBeenCalled();
    expect(webhookUpdate).toHaveBeenCalled();
  });

  it("persists Meta failure details when the locked submitted message fails", async () => {
    queryRaw.mockResolvedValue([
      {
        id: "fc91b640-d290-42ad-89cc-30f76122098c",
        status: MessageStatus.SUBMITTED,
        tenantId: "123e4567-e89b-12d3-a456-426614174000",
      },
    ]);

    const payload = deliveryPayload("wamid.test-3", "failed", "1700000002", [
      {
        code: 131047,
        title: "Re-engagement message",
        error_data: { details: "A template is required outside the customer service window." },
      },
    ]);

    await service.processWebhookEvent("e1ca2912-e4bf-4623-9dca-687242882740", payload);

    expect(messageUpdate).toHaveBeenCalledWith({
      where: { id: "fc91b640-d290-42ad-89cc-30f76122098c" },
      data: expect.objectContaining({
        status: MessageStatus.FAILED,
        errorCode: "131047",
        errorMessage: "Re-engagement message",
        failedAt: new Date(1700000002 * 1000),
      }),
    });
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        eventType: "message.failed",
        sourceEventKey: "wamid.test-3:FAILED:1700000002",
        data: expect.objectContaining({
          errorCode: "131047",
          status: MessageStatus.FAILED,
        }),
      }),
    );
  });

  it.each([
    ["sent", MessageStatus.SENT],
    ["delivered", MessageStatus.DELIVERED],
    ["read", MessageStatus.READ],
    ["failed", MessageStatus.FAILED],
  ] as const)(
    "records but does not reapply duplicate %s provider status",
    async (providerStatus, persistedStatus) => {
      queryRaw.mockResolvedValue([
        {
          id: "2ad81c5f-a383-431e-92f2-bc16593a3654",
          status: persistedStatus,
          tenantId: "123e4567-e89b-12d3-a456-426614174000",
        },
      ]);

      await service.processWebhookEvent(
        "abf6e6dd-8b7d-4639-87d2-c0f9ff08bb5f",
        deliveryPayload("wamid.duplicate", providerStatus, "1700000099"),
      );

      expect(statusEventCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: persistedStatus,
          createdAt: new Date(1700000099 * 1000),
        }),
      });
      expect(messageUpdate).not.toHaveBeenCalled();
      expect(fanoutEnqueue).not.toHaveBeenCalled();
      expect(webhookUpdate).toHaveBeenCalledWith({
        where: { id: "abf6e6dd-8b7d-4639-87d2-c0f9ff08bb5f" },
        data: expect.objectContaining({ processed: true }),
      });
    },
  );

  it("marks an event processed when the provider message is unknown", async () => {
    queryRaw.mockResolvedValue([]);

    await service.processWebhookEvent(
      "570ec553-2100-44d1-bb0a-8d4940858a5e",
      deliveryPayload("wamid.unknown", "delivered", "1700000003"),
    );

    expect(statusEventCreate).not.toHaveBeenCalled();
    expect(messageUpdate).not.toHaveBeenCalled();
    expect(webhookUpdate).toHaveBeenCalledWith({
      where: { id: "570ec553-2100-44d1-bb0a-8d4940858a5e" },
      data: expect.objectContaining({ processed: true }),
    });
  });
});

function renderSql(value: unknown): string {
  if (!value || typeof value !== "object") {
    return "";
  }
  const strings = (value as { strings?: readonly string[] }).strings;
  return strings?.join(" ") ?? "";
}

function deliveryPayload(id: string, status: string, timestamp: string, errors?: unknown[]) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              statuses: [
                {
                  id,
                  status,
                  timestamp,
                  ...(errors ? { errors } : {}),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}
