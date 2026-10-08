import { jest } from "@jest/globals";
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import { ApiScope } from "../src/auth/auth.constants.js";
import {
  ClientWebhookDeliveriesService,
} from "../src/client-webhooks/client-webhook-deliveries.service.js";
import {
  ClientWebhookDeliveryState,
} from "../src/client-webhooks/dto/client-webhook-delivery-query.dto.js";

describe("ClientWebhookDeliveriesService", () => {
  const deliveryFindFirst = jest.fn();
  const deliveryFindMany = jest.fn();
  const deliveryUpdateMany = jest.fn();
  const deliveryFindFirstOrThrow = jest.fn();
  const attemptFindFirst = jest.fn();
  const attemptFindMany = jest.fn();
  const attemptCreateMany = jest.fn();
  const auditCreate = jest.fn();
  const transaction = jest.fn();

  const transactionClient = {
    clientWebhookDelivery: {
      findFirst: deliveryFindFirst,
      updateMany: deliveryUpdateMany,
      findFirstOrThrow: deliveryFindFirstOrThrow,
    },
    clientWebhookDeliveryAttempt: {
      createMany: attemptCreateMany,
    },
    auditLog: { create: auditCreate },
  };

  const prisma = {
    clientWebhookDelivery: {
      findFirst: deliveryFindFirst,
      findMany: deliveryFindMany,
    },
    clientWebhookDeliveryAttempt: {
      findFirst: attemptFindFirst,
      findMany: attemptFindMany,
    },
    $transaction: transaction,
  };

  const service = new ClientWebhookDeliveriesService(prisma as never);
  const principal = {
    tenantId: "123e4567-e89b-12d3-a456-426614174000",
    apiKeyId: "1dd2cc1d-c7c8-4822-ab16-29700ee9d3d4",
    scopes: [
      ApiScope.CLIENT_WEBHOOKS_READ,
      ApiScope.CLIENT_WEBHOOKS_WRITE,
    ],
  };

  const baseRow = {
    id: "36c0d948-7360-4c15-91ea-0ab9f5bb7567",
    endpointId: "0f720b60-33f5-4bdf-996d-ad6b8876e3ce",
    eventType: "message.delivered",
    sourceEventKey: "wamid.1:DELIVERED:1700000000",
    signingSecretVersion: 4,
    attemptCount: 3,
    redriveCount: 2,
    nextAttemptAt: new Date("2026-10-06T00:00:00.000Z"),
    processingLeaseUntil: null,
    deliveredAt: null,
    failedAt: new Date("2026-10-06T00:05:00.000Z"),
    responseStatus: 400,
    lastError: "Client webhook returned HTTP 400",
    createdAt: new Date("2026-10-06T00:00:00.000Z"),
    updatedAt: new Date("2026-10-06T00:05:00.000Z"),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    transaction.mockImplementation(
      async (callback: (client: typeof transactionClient) => Promise<unknown>) =>
        callback(transactionClient),
    );
    deliveryFindMany.mockResolvedValue([]);
    attemptFindFirst.mockResolvedValue(null);
    attemptFindMany.mockResolvedValue([]);
    attemptCreateMany.mockResolvedValue({ count: 1 });
    deliveryUpdateMany.mockResolvedValue({ count: 1 });
    deliveryFindFirstOrThrow.mockResolvedValue({
      ...baseRow,
      attemptCount: 0,
      redriveCount: 3,
      nextAttemptAt: new Date(),
      failedAt: null,
      responseStatus: null,
      lastError: null,
    });
    auditCreate.mockResolvedValue({});
  });

  it("lists tenant delivery metadata without selecting raw payload or secrets", async () => {
    deliveryFindMany.mockResolvedValue([
      baseRow,
      {
        ...baseRow,
        id: "ab5e774b-d1bc-4c42-9c8b-b022a381ae3f",
        failedAt: null,
        responseStatus: null,
        lastError: null,
      },
    ]);

    const result = await service.list(principal.tenantId, {
      status: "all",
      limit: 50,
    });

    expect(deliveryFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: principal.tenantId,
        }),
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 51,
        select: expect.not.objectContaining({
          payload: true,
        }),
      }),
    );

    expect(result.items[0]).toEqual(
      expect.objectContaining({
        id: baseRow.id,
        state: ClientWebhookDeliveryState.FAILED,
      }),
    );
    expect(JSON.stringify(result)).not.toContain("payload");
    expect(JSON.stringify(result)).not.toContain("secretCiphertext");
  });

  it("rejects a cursor that does not belong to the tenant", async () => {
    deliveryFindFirst.mockResolvedValue(null);

    await expect(
      service.list(principal.tenantId, {
        status: "all",
        limit: 50,
        cursor: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(deliveryFindMany).not.toHaveBeenCalled();
  });

  it("applies failed-state filtering without losing cursor ordering predicates", async () => {
    deliveryFindFirst.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      createdAt: new Date("2026-10-06T01:00:00.000Z"),
    });

    await service.list(principal.tenantId, {
      status: ClientWebhookDeliveryState.FAILED,
      endpointId: baseRow.endpointId,
      eventType: "message.delivered" as never,
      cursor: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      limit: 25,
    });

    expect(deliveryFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: principal.tenantId,
          endpointId: baseRow.endpointId,
          eventType: "message.delivered",
          AND: expect.arrayContaining([
            expect.objectContaining({
              OR: expect.any(Array),
            }),
            { failedAt: { not: null } },
          ]),
        }),
        take: 26,
      }),
    );
  });

  it("lists bounded tenant attempt evidence without payload or secret material", async () => {
    deliveryFindFirst.mockResolvedValue({ id: baseRow.id });
    attemptFindMany.mockResolvedValue([
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        redriveSequence: 2,
        attemptNumber: 3,
        outcome: "FAILED_TERMINAL",
        startedAt: new Date("2026-10-06T00:04:59.900Z"),
        completedAt: new Date("2026-10-06T00:05:00.000Z"),
        durationMs: 100,
        responseStatus: 400,
        errorSummary: "Client webhook returned HTTP 400",
        createdAt: new Date("2026-10-06T00:05:00.000Z"),
      },
    ]);

    const result = await service.listAttempts(
      principal.tenantId,
      baseRow.id,
      { limit: 25 },
    );

    expect(deliveryFindFirst).toHaveBeenCalledWith({
      where: { id: baseRow.id, tenantId: principal.tenantId },
      select: { id: true },
    });
    expect(attemptFindMany).toHaveBeenCalledWith({
      where: {
        tenantId: principal.tenantId,
        deliveryId: baseRow.id,
        AND: [{}],
      },
      orderBy: [
        { redriveSequence: "desc" },
        { attemptNumber: "desc" },
        { createdAt: "desc" },
        { id: "desc" },
      ],
      take: 26,
      select: {
        id: true,
        redriveSequence: true,
        attemptNumber: true,
        outcome: true,
        startedAt: true,
        completedAt: true,
        durationMs: true,
        responseStatus: true,
        errorSummary: true,
        createdAt: true,
      },
    });
    expect(result.items).toHaveLength(1);
    expect(result.nextCursor).toBeNull();
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("payload");
    expect(serialized).not.toContain("secretCiphertext");
  });

  it("paginates attempt history with a cursor scoped to the same tenant and delivery", async () => {
    const cursor = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    deliveryFindFirst.mockResolvedValue({ id: baseRow.id });
    attemptFindFirst.mockResolvedValue({
      id: cursor,
      redriveSequence: 3,
      attemptNumber: 4,
    });
    attemptFindMany.mockResolvedValue([
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        redriveSequence: 3,
        attemptNumber: 3,
        outcome: "RETRY_SCHEDULED",
        startedAt: new Date("2026-10-06T00:10:00.000Z"),
        completedAt: new Date("2026-10-06T00:10:00.100Z"),
        durationMs: 100,
        responseStatus: 503,
        errorSummary: "retry",
        createdAt: new Date("2026-10-06T00:10:00.100Z"),
      },
      {
        id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        redriveSequence: 3,
        attemptNumber: 2,
        outcome: "RETRY_SCHEDULED",
        startedAt: new Date("2026-10-06T00:09:00.000Z"),
        completedAt: new Date("2026-10-06T00:09:00.100Z"),
        durationMs: 100,
        responseStatus: 503,
        errorSummary: "retry",
        createdAt: new Date("2026-10-06T00:09:00.100Z"),
      },
      {
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        redriveSequence: 3,
        attemptNumber: 1,
        outcome: "FAILED_TERMINAL",
        startedAt: new Date("2026-10-06T00:08:00.000Z"),
        completedAt: new Date("2026-10-06T00:08:00.100Z"),
        durationMs: 100,
        responseStatus: 400,
        errorSummary: "terminal",
        createdAt: new Date("2026-10-06T00:08:00.100Z"),
      },
    ]);

    const result = await service.listAttempts(
      principal.tenantId,
      baseRow.id,
      { cursor, limit: 2 },
    );

    expect(attemptFindFirst).toHaveBeenCalledWith({
      where: {
        id: cursor,
        tenantId: principal.tenantId,
        deliveryId: baseRow.id,
      },
      select: {
        id: true,
        redriveSequence: true,
        attemptNumber: true,
      },
    });
    expect(attemptFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: principal.tenantId,
          deliveryId: baseRow.id,
          AND: [
            {
              OR: [
                { redriveSequence: { lt: 3 } },
                {
                  redriveSequence: 3,
                  attemptNumber: { lt: 4 },
                },
              ],
            },
          ],
        },
        take: 3,
      }),
    );
    expect(result.items).toHaveLength(2);
    expect(result.nextCursor).toBe(
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    );
  });

  it("rejects an attempt cursor from another tenant or delivery", async () => {
    deliveryFindFirst.mockResolvedValue({ id: baseRow.id });
    attemptFindFirst.mockResolvedValue(null);

    await expect(
      service.listAttempts(
        principal.tenantId,
        baseRow.id,
        {
          cursor: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          limit: 50,
        },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(attemptFindMany).not.toHaveBeenCalled();
  });

  it("does not reveal attempt history for a delivery owned by another tenant", async () => {
    deliveryFindFirst.mockResolvedValue(null);

    await expect(
      service.listAttempts(
        principal.tenantId,
        baseRow.id,
        { limit: 50 },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(attemptFindMany).not.toHaveBeenCalled();
  });

  it("rejects an unsafe attempt-history page size before querying", async () => {
    await expect(
      service.listAttempts(
        principal.tenantId,
        baseRow.id,
        { limit: 101 },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(deliveryFindFirst).not.toHaveBeenCalled();
    expect(attemptFindMany).not.toHaveBeenCalled();
  });

  it("redrives only the tenant failed delivery and resets retry state atomically", async () => {
    deliveryFindFirst.mockResolvedValue({
      id: baseRow.id,
      endpointId: baseRow.endpointId,
      eventType: baseRow.eventType,
      attemptCount: baseRow.attemptCount,
      redriveCount: baseRow.redriveCount,
      failedAt: baseRow.failedAt,
      responseStatus: baseRow.responseStatus,
      lastError: baseRow.lastError,
    });

    const result = await service.redrive(
      principal,
      baseRow.id,
      { ipAddress: "203.0.113.10", userAgent: "test-agent" },
    );

    expect(attemptCreateMany).toHaveBeenCalledWith({
      data: [{
        tenantId: principal.tenantId,
        endpointId: baseRow.endpointId,
        deliveryId: baseRow.id,
        redriveSequence: baseRow.redriveCount,
        attemptNumber: baseRow.attemptCount,
        outcome: "FAILED_TERMINAL",
        startedAt: baseRow.failedAt,
        completedAt: baseRow.failedAt,
        durationMs: 0,
        responseStatus: baseRow.responseStatus,
        errorSummary: baseRow.lastError,
      }],
      skipDuplicates: true,
    });

    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: baseRow.id,
        tenantId: principal.tenantId,
        failedAt: { not: null },
      },
      data: {
        attemptCount: 0,
        redriveCount: { increment: 1 },
        nextAttemptAt: expect.any(Date),
        processingLeaseUntil: null,
        deliveredAt: null,
        failedAt: null,
        responseStatus: null,
        lastError: null,
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        id: baseRow.id,
        attemptCount: 0,
        redriveCount: 3,
        state: ClientWebhookDeliveryState.PENDING,
      }),
    );
    const resetData = deliveryUpdateMany.mock.calls[0]?.[0]?.data;
    expect(resetData).not.toHaveProperty("signingSecretVersion");

    const auditPayload = JSON.stringify(auditCreate.mock.calls[0]?.[0]);
    expect(auditPayload).toContain("client_webhook.delivery_redriven");
    expect(auditPayload).toContain(baseRow.endpointId);
    expect(auditPayload).toContain('"previousRedriveCount":2');
    expect(auditPayload).not.toContain("payload");
    expect(auditPayload).not.toContain("ciphertext");
  });

  it("does not reveal whether another tenant owns a delivery", async () => {
    deliveryFindFirst.mockResolvedValue(null);

    await expect(
      service.redrive(principal, baseRow.id),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(deliveryUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects redrive of a pending or delivered row", async () => {
    deliveryFindFirst.mockResolvedValue({
      id: baseRow.id,
      endpointId: baseRow.endpointId,
      eventType: baseRow.eventType,
      attemptCount: 1,
      redriveCount: 0,
      failedAt: null,
      responseStatus: null,
    });

    await expect(
      service.redrive(principal, baseRow.id),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(deliveryUpdateMany).not.toHaveBeenCalled();
  });

  it("fails safely if delivery state changes concurrently before reset", async () => {
    deliveryFindFirst.mockResolvedValue({
      id: baseRow.id,
      endpointId: baseRow.endpointId,
      eventType: baseRow.eventType,
      attemptCount: baseRow.attemptCount,
      redriveCount: baseRow.redriveCount,
      failedAt: baseRow.failedAt,
      responseStatus: baseRow.responseStatus,
      lastError: baseRow.lastError,
    });
    deliveryUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.redrive(principal, baseRow.id),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(attemptCreateMany).toHaveBeenCalledTimes(1);
    expect(deliveryFindFirstOrThrow).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });
});
